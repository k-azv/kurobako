import type { CanvasNode, MediaPreview } from "@/api/client";
import type { VersionKind } from "@/components/shared/workspaceContracts";
import type { CanvasFlowNode } from "./nodes/NodeFrame";
import type { FlowInstance } from "./projectAssetPlacement";

const VERSION_NODE_WIDTH = 224;
const VERSION_DEFAULT_MEDIA_HEIGHT = 126;
const VERSION_AUDIO_NODE_HEIGHT = 64;
const VERSION_BRANCH_GAP_X = 36;
const VERSION_BRANCH_GAP_Y = 24;
const VERSION_BRANCH_MAX_ROWS_PER_COLUMN = 6;

export interface VersionNodeSize {
  readonly width: number;
  readonly height: number;
}

export interface CanvasBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface CanvasPoint {
  readonly x: number;
  readonly y: number;
}

function isPositiveFinite(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isVersionKind(type: string | undefined): type is VersionKind {
  return type === "image" || type === "video" || type === "audio";
}

export function deriveVersionNodeSize(
  kind: VersionKind,
  media?: MediaPreview | null,
): VersionNodeSize {
  if (kind === "audio") {
    return { width: VERSION_NODE_WIDTH, height: VERSION_AUDIO_NODE_HEIGHT };
  }
  if (media && isPositiveFinite(media.width) && isPositiveFinite(media.height)) {
    return {
      width: VERSION_NODE_WIDTH,
      height: VERSION_NODE_WIDTH * (media.height / media.width),
    };
  }
  return { width: VERSION_NODE_WIDTH, height: VERSION_DEFAULT_MEDIA_HEIGHT };
}

function resolveObstacleWidth(
  measuredWidth: number | undefined,
  explicitWidth: number | undefined,
  recordWidth: number | undefined,
): number {
  if (isPositiveFinite(measuredWidth)) return measuredWidth;
  if (isPositiveFinite(explicitWidth)) return explicitWidth;
  if (isPositiveFinite(recordWidth)) return recordWidth;
  return VERSION_NODE_WIDTH;
}

export function resolveCanvasObstacleBox(
  flow: Pick<FlowInstance, "getInternalNode" | "getNode"> | null,
  flowNode: CanvasFlowNode | undefined,
  record: CanvasNode | undefined,
): CanvasBox | null {
  const nodeID = flowNode?.id ?? record?.node.id;
  if (!nodeID) return null;
  const internal = flow?.getInternalNode(nodeID);
  const liveNode = flow?.getNode(nodeID);
  const hasParent = Boolean(internal?.parentId ?? flowNode?.parentId ?? liveNode?.parentId);
  // 顶层节点直读受控最新 position 防撤销后读到 React Flow 延迟同步的旧内部坐标，分组子节点走绝对坐标
  const position = hasParent
    ? (internal?.internals?.positionAbsolute ?? flowNode?.position ?? liveNode?.position)
    : (flowNode?.position ?? liveNode?.position ?? internal?.internals?.positionAbsolute);
  const resolvedPosition = position ?? (record ? { x: record.x, y: record.y } : null);
  if (!resolvedPosition) return null;

  const width = resolveObstacleWidth(
    internal?.measured?.width ?? liveNode?.measured?.width ?? flowNode?.measured?.width,
    internal?.width ?? liveNode?.width ?? flowNode?.width,
    record?.width,
  );

  const type = flowNode?.type ?? liveNode?.type ?? internal?.type ?? record?.node.type;
  const media = flowNode?.data.media ?? liveNode?.data.media ?? record?.node.media ?? null;
  const measuredHeight =
    internal?.measured?.height ?? liveNode?.measured?.height ?? flowNode?.measured?.height;
  const explicitHeight = internal?.height ?? liveNode?.height ?? flowNode?.height;
  // 后端新建节点统一写入默认 126px 高度；首帧测量完成前须按媒体宽高比或音频固定高度推导避免竖图重叠
  let height: number;
  if (isPositiveFinite(measuredHeight)) {
    height = measuredHeight;
  } else if (isPositiveFinite(explicitHeight) && explicitHeight !== VERSION_DEFAULT_MEDIA_HEIGHT) {
    height = explicitHeight;
  } else if (isVersionKind(type)) {
    height = deriveVersionNodeSize(type, media).height;
  } else if (isPositiveFinite(record?.height)) {
    height = record.height;
  } else {
    height = VERSION_DEFAULT_MEDIA_HEIGHT;
  }

  return { x: resolvedPosition.x, y: resolvedPosition.y, width, height };
}

export function computeCenteredBranchDropPosition(
  flowPoint: CanvasPoint,
  targetSize: VersionNodeSize,
): CanvasPoint {
  return {
    x: flowPoint.x - targetSize.width / 2,
    y: flowPoint.y - targetSize.height / 2,
  };
}

function boxesOverlap(left: CanvasBox, right: CanvasBox): boolean {
  return (
    left.x < right.x + right.width &&
    left.x + left.width > right.x &&
    left.y < right.y + right.height &&
    left.y + left.height > right.y
  );
}

export function computeRightSideBranchPosition(
  sourceBox: CanvasBox,
  targetSize: VersionNodeSize,
  existingBoxes: readonly CanvasBox[],
): CanvasPoint {
  const baseX = sourceBox.x + sourceBox.width + VERSION_BRANCH_GAP_X;
  const baseY = sourceBox.y;
  const stepX = targetSize.width + VERSION_BRANCH_GAP_X;
  const stepY = targetSize.height + VERSION_BRANCH_GAP_Y;
  const maxCols = existingBoxes.length + 2;

  for (let col = 0; col < maxCols; col += 1) {
    const candidateX = baseX + col * stepX;
    for (let row = 0; row < VERSION_BRANCH_MAX_ROWS_PER_COLUMN; row += 1) {
      const candidateY = baseY + row * stepY;
      const candidate: CanvasBox = {
        x: candidateX,
        y: candidateY,
        width: targetSize.width,
        height: targetSize.height,
      };
      if (!existingBoxes.some((box) => boxesOverlap(candidate, box))) {
        return { x: candidateX, y: candidateY };
      }
    }
  }
  return { x: baseX, y: baseY };
}
