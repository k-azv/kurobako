import type { CanvasNode, MediaPreview, NodeLayoutUpdate } from "@/api/client";
import type { NodeKind } from "@/components/nodeKinds";
import type { CanvasFlowNode } from "./nodes/NodeFrame";
import type { FlowInstance } from "./projectAssetPlacement";

const DEFAULT_NODE_WIDTH = 224;
const DEFAULT_AUDIO_NODE_HEIGHT = 64;
const DEFAULT_TEXT_NODE_HEIGHT = 0;

const DEFAULT_MEDIA_ASPECT_RATIO = 16 / 9;
const MIN_MEDIA_NODE_WIDTH = 160;
const MIN_AUDIO_NODE_WIDTH = 180;
const MIN_TEXT_NODE_WIDTH = 160;
const MAX_NODE_WIDTH = 1200;
const MIN_TEXT_NODE_HEIGHT = 126;
const MAX_TEXT_NODE_HEIGHT = 960;

const RESET_TOLERANCE_PX = 0.01;

export type ResizeHandle = "nw" | "ne" | "se" | "sw" | "n" | "e" | "s" | "w";

export interface NodeDisplaySizeInput {
  kind: NodeKind;
  width?: number | null;
  height?: number | null;
  media?: Pick<MediaPreview, "width" | "height"> | null;
  measuredHeight?: number | null;
}

export interface NodeDisplaySize {
  readonly width: number;
  readonly height: number;
  readonly explicitHeight: boolean;
  readonly aspectRatio: number;
}

export interface NodeLayoutBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ResizeStartLayout {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly explicitHeight?: boolean;
}

export interface ResizedLayoutResult {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function minNodeWidthForKind(kind: NodeKind): number {
  return kind === "audio" ? MIN_AUDIO_NODE_WIDTH : MIN_MEDIA_NODE_WIDTH;
}

function mediaAspectRatio(media?: Pick<MediaPreview, "width" | "height"> | null): number {
  if (
    media &&
    Number.isFinite(media.width) &&
    Number.isFinite(media.height) &&
    media.width > 0 &&
    media.height > 0
  ) {
    return media.width / media.height;
  }
  return DEFAULT_MEDIA_ASPECT_RATIO;
}

export function resolveNodeDisplaySize(input: NodeDisplaySizeInput): NodeDisplaySize {
  const { kind, width: rawWidth, height: rawHeight, media, measuredHeight } = input;
  const minWidth = minNodeWidthForKind(kind);
  const width =
    typeof rawWidth === "number" && Number.isFinite(rawWidth) && rawWidth > 0
      ? clamp(rawWidth, minWidth, MAX_NODE_WIDTH)
      : DEFAULT_NODE_WIDTH;

  if (kind === "image" || kind === "video") {
    const aspectRatio = mediaAspectRatio(media);
    return {
      width,
      height: width / aspectRatio,
      explicitHeight: false,
      aspectRatio,
    };
  }

  if (kind === "audio") {
    const height =
      typeof measuredHeight === "number" && Number.isFinite(measuredHeight) && measuredHeight > 0
        ? measuredHeight
        : DEFAULT_AUDIO_NODE_HEIGHT;
    return {
      width,
      height,
      explicitHeight: false,
      aspectRatio: width / height,
    };
  }

  if (
    typeof rawHeight === "number" &&
    Number.isFinite(rawHeight) &&
    rawHeight >= MIN_TEXT_NODE_HEIGHT
  ) {
    const height = clamp(rawHeight, MIN_TEXT_NODE_HEIGHT, MAX_TEXT_NODE_HEIGHT);
    return {
      width,
      height,
      explicitHeight: true,
      aspectRatio: width / height,
    };
  }

  const height =
    typeof measuredHeight === "number" && Number.isFinite(measuredHeight) && measuredHeight > 0
      ? measuredHeight
      : MIN_TEXT_NODE_HEIGHT;
  return {
    width,
    height,
    explicitHeight: false,
    aspectRatio: width / height,
  };
}

export type BoundsFlow = Pick<FlowInstance, "getNode"> &
  Partial<Pick<FlowInstance, "getInternalNode">>;

function firstPositiveFinite(
  ...values: readonly (number | undefined | null)[]
): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return value;
    }
  }
  return undefined;
}

function firstFinite(...values: readonly (number | undefined | null)[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

export function resolveCanvasNodeBounds(
  nodeID: string,
  flow: BoundsFlow | null,
  fallbackNode?: CanvasFlowNode,
  fallbackRecord?: CanvasNode,
): NodeLayoutBounds | null {
  const internal = flow?.getInternalNode?.(nodeID);
  const flowNode = flow?.getNode(nodeID);
  if (!internal && !flowNode && !fallbackNode && !fallbackRecord) return null;

  const hasParent = Boolean(internal?.parentId ?? fallbackNode?.parentId ?? flowNode?.parentId);
  // 顶层节点直读受控最新 position 防撤销后读到 React Flow 延迟同步的旧内部坐标，分组子节点走绝对坐标
  const position = hasParent
    ? (internal?.internals?.positionAbsolute ?? fallbackNode?.position ?? flowNode?.position)
    : (fallbackNode?.position ?? flowNode?.position ?? internal?.internals?.positionAbsolute);
  const resolvedPosition =
    position ?? (fallbackRecord ? { x: fallbackRecord.x, y: fallbackRecord.y } : null);
  if (!resolvedPosition) return null;

  const kind = (fallbackNode?.type ??
    flowNode?.type ??
    internal?.type ??
    fallbackRecord?.node.type ??
    "image") as NodeKind;
  const width = firstPositiveFinite(
    fallbackNode?.data?.layoutWidth,
    flowNode?.data?.layoutWidth,
    fallbackRecord?.width,
    internal?.measured?.width,
    flowNode?.measured?.width,
    fallbackNode?.measured?.width,
    internal?.width,
    flowNode?.width,
    fallbackNode?.width,
  );
  const height = firstFinite(
    fallbackNode?.data?.layoutHeight,
    flowNode?.data?.layoutHeight,
    fallbackRecord?.height,
  );
  const media =
    fallbackNode?.data?.media ?? flowNode?.data?.media ?? fallbackRecord?.node.media ?? null;
  const measuredHeight = firstPositiveFinite(
    internal?.measured?.height,
    flowNode?.measured?.height,
    fallbackNode?.measured?.height,
  );
  const size = resolveNodeDisplaySize({ kind, width, height, media, measuredHeight });

  return { x: resolvedPosition.x, y: resolvedPosition.y, width: size.width, height: size.height };
}

export interface ComputeResizedLayoutInput {
  readonly start: ResizeStartLayout;
  readonly handle: ResizeHandle;
  readonly deltaFlowX: number;
  readonly deltaFlowY: number;
  readonly kind: NodeKind;
  readonly media?: MediaPreview | null;
}

export function computeResizedLayout(input: ComputeResizedLayoutInput): ResizedLayoutResult {
  const { start, handle, deltaFlowX, deltaFlowY, kind, media } = input;
  if (kind === "image" || kind === "video") {
    const ratio = mediaAspectRatio(media);
    const startHeight = start.width / ratio;
    const signX = handle.includes("e") ? 1 : -1;
    const signY = handle.includes("s") ? 1 : -1;
    const relX = Math.abs(deltaFlowX) / Math.max(start.width, 1);
    const relY = Math.abs(deltaFlowY) / Math.max(startHeight, 1);
    const rawWidth =
      relX >= relY ? start.width + signX * deltaFlowX : (startHeight + signY * deltaFlowY) * ratio;
    const width = clamp(rawWidth, MIN_MEDIA_NODE_WIDTH, MAX_NODE_WIDTH);
    const height = width / ratio;
    const anchorX = signX === -1 ? start.x + start.width : start.x;
    const anchorY = signY === -1 ? start.y + startHeight : start.y;
    return {
      x: signX === -1 ? anchorX - width : anchorX,
      y: signY === -1 ? anchorY - height : anchorY,
      width,
      height,
    };
  }

  if (kind === "audio") {
    const signX = handle === "e" ? 1 : -1;
    const width = clamp(start.width + signX * deltaFlowX, MIN_AUDIO_NODE_WIDTH, MAX_NODE_WIDTH);
    const posX = signX === -1 ? start.x + start.width - width : start.x;
    return {
      x: posX,
      y: start.y,
      width,
      height: DEFAULT_AUDIO_NODE_HEIGHT,
    };
  }

  const movesLeft = handle.includes("w");
  const movesRight = handle.includes("e");
  const movesTop = handle.includes("n");
  const movesBottom = handle.includes("s");

  let posX = start.x;
  let width = start.width;
  if (movesLeft || movesRight) {
    const signX = movesRight ? 1 : -1;
    width = clamp(start.width + signX * deltaFlowX, MIN_TEXT_NODE_WIDTH, MAX_NODE_WIDTH);
    posX = movesLeft ? start.x + start.width - width : start.x;
  }

  let posY = start.y;
  let height: number;
  if (movesTop || movesBottom) {
    const signY = movesBottom ? 1 : -1;
    const baseHeight = Math.max(start.height, MIN_TEXT_NODE_HEIGHT);
    const nextHeight = clamp(
      baseHeight + signY * deltaFlowY,
      MIN_TEXT_NODE_HEIGHT,
      MAX_TEXT_NODE_HEIGHT,
    );
    if (
      !start.explicitHeight &&
      Math.abs(width - start.width) < 0.5 &&
      Math.abs(nextHeight - start.height) < 0.5
    ) {
      height = DEFAULT_TEXT_NODE_HEIGHT;
    } else {
      height = nextHeight;
      posY = movesTop ? start.y + baseHeight - nextHeight : start.y;
    }
  } else {
    height = start.explicitHeight
      ? clamp(start.height, MIN_TEXT_NODE_HEIGHT, MAX_TEXT_NODE_HEIGHT)
      : DEFAULT_TEXT_NODE_HEIGHT;
  }

  return { x: posX, y: posY, width, height };
}

export function computeResetNodeLayout(
  kind: NodeKind,
  currentLayout: NodeLayoutUpdate,
  media?: MediaPreview | null,
): NodeLayoutUpdate | null {
  const display = resolveNodeDisplaySize({
    kind,
    width: currentLayout.width,
    height: currentLayout.height,
    media,
  });
  const atDefaultWidth = Math.abs(display.width - DEFAULT_NODE_WIDTH) < RESET_TOLERANCE_PX;

  if (kind === "image" || kind === "video") {
    if (atDefaultWidth) return null;
    return {
      id: currentLayout.id,
      x: currentLayout.x,
      y: currentLayout.y,
      width: DEFAULT_NODE_WIDTH,
      height: DEFAULT_NODE_WIDTH / display.aspectRatio,
    };
  }

  if (kind === "audio") {
    if (atDefaultWidth) return null;
    return {
      id: currentLayout.id,
      x: currentLayout.x,
      y: currentLayout.y,
      width: DEFAULT_NODE_WIDTH,
      height: DEFAULT_AUDIO_NODE_HEIGHT,
    };
  }

  if (atDefaultWidth && !display.explicitHeight) return null;
  return {
    id: currentLayout.id,
    x: currentLayout.x,
    y: currentLayout.y,
    width: DEFAULT_NODE_WIDTH,
    height: DEFAULT_TEXT_NODE_HEIGHT,
  };
}
