import type { CanvasNode, MediaPreview } from "@/api/client";
import type { VersionKind } from "@/components/shared/workspaceContracts";
import { activeMessages } from "@/lib/i18n";
import { canvasStore } from "./canvasStore";
import { resolveCanvasNodeBounds, resolveNodeDisplaySize } from "./nodeGeometry";
import type { CanvasFlowNode } from "./nodes/NodeFrame";
import type { FlowInstance } from "./projectAssetPlacement";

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

export function deriveVersionNodeSize(
  kind: VersionKind,
  media?: MediaPreview | null,
): VersionNodeSize {
  const size = resolveNodeDisplaySize({ kind, media });
  return { width: size.width, height: size.height };
}

export function resolveCanvasObstacleBox(
  flow: Pick<FlowInstance, "getInternalNode" | "getNode"> | null,
  flowNode: CanvasFlowNode | undefined,
  record: CanvasNode | undefined,
): CanvasBox | null {
  const nodeID = flowNode?.id ?? record?.node.id;
  if (!nodeID) return null;
  return resolveCanvasNodeBounds(nodeID, flow, flowNode, record);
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
  const maxRight = existingBoxes.reduce(
    (right, box) => Math.max(right, box.x + box.width),
    sourceBox.x + sourceBox.width,
  );
  return { x: maxRight + VERSION_BRANCH_GAP_X, y: baseY };
}

export function computeDerivedNodeRightPosition(input: {
  readonly sourceNodeID: string;
  readonly targetKind: VersionKind;
  readonly targetMedia?: Pick<MediaPreview, "width" | "height"> | null;
  readonly flow: FlowInstance | null;
}): CanvasPoint {
  const state = canvasStore.getState();
  const sourceRecord = state.records.find((record) => record.node.id === input.sourceNodeID);
  if (!sourceRecord) {
    throw new Error(activeMessages().errNodeNotFound());
  }
  const nodesByID = new Map(state.nodes.map((node) => [node.id, node]));
  const sourceBox = resolveCanvasObstacleBox(
    input.flow,
    nodesByID.get(input.sourceNodeID),
    sourceRecord,
  );
  if (!sourceBox) {
    throw new Error(activeMessages().errNodeNotFound());
  }
  const existingBoxes = state.records
    .map((record) => resolveCanvasObstacleBox(input.flow, nodesByID.get(record.node.id), record))
    .filter((box): box is NonNullable<typeof box> => box !== null);
  const displaySize = resolveNodeDisplaySize({
    kind: input.targetKind,
    media: input.targetMedia,
  });
  return computeRightSideBranchPosition(
    sourceBox,
    { width: displaySize.width, height: displaySize.height },
    existingBoxes,
  );
}
