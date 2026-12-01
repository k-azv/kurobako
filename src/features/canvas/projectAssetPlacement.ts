import type { NodeKind } from "@/components/nodeKinds";
import type { Asset } from "@/mygo";

type CanvasPoint = { x: number; y: number };
export type ProjectAssetCommit = (nodeID: string) => void;

export interface ProjectAssetPlacementDependencies {
  screenToFlowPosition: (point: CanvasPoint) => CanvasPoint;
  createCanvasNode: (
    kind: NodeKind,
    flowX: number,
    flowY: number,
  ) => Promise<{ node: { id: string } }>;
  bindNodeContent: (nodeID: string, assetID: string) => Promise<unknown>;
  deleteNodes: (nodeIDs: string[]) => Promise<void>;
  reloadCanvas: (changedNodeID?: string) => Promise<void>;
  pushUndo: (entry: () => Promise<void>) => void;
  onCommitted: ProjectAssetCommit;
}

export interface ProjectAssetPlacementResult {
  nodeID: string;
  refreshError: unknown | null;
}

/**
 * Creates a same-kind node for an existing project asset. A binding failure removes only the
 * incomplete node. Once binding succeeds the addition is committed; a later canvas reload
 * failure is returned separately so the caller does not present the addition as retryable.
 */
export async function createCanvasNodeFromProjectAsset(
  asset: Asset,
  screenPoint: CanvasPoint,
  nodeOffset: CanvasPoint,
  dependencies: ProjectAssetPlacementDependencies,
): Promise<ProjectAssetPlacementResult> {
  const kind = projectAssetNodeKind(asset.kind);
  const position = dependencies.screenToFlowPosition(screenPoint);
  const created = await dependencies.createCanvasNode(
    kind,
    position.x + nodeOffset.x,
    position.y + nodeOffset.y,
  );
  const nodeID = created.node.id;
  try {
    await dependencies.bindNodeContent(nodeID, asset.id);
  } catch (cause) {
    try {
      await dependencies.deleteNodes([nodeID]);
    } catch (cleanupCause) {
      throw new Error(
        `${errorMessage(cause, "绑定素材失败")}；清理未完成节点失败：${errorMessage(cleanupCause, "未知原因")}`,
        { cause },
      );
    }
    throw cause;
  }

  dependencies.pushUndo(async () => {
    await dependencies.deleteNodes([nodeID]);
    await dependencies.reloadCanvas();
  });
  dependencies.onCommitted(nodeID);
  try {
    await dependencies.reloadCanvas(nodeID);
    return { nodeID, refreshError: null };
  } catch (cause) {
    return { nodeID, refreshError: cause };
  }
}

function projectAssetNodeKind(kind: string): Exclude<NodeKind, "text"> {
  if (kind === "image" || kind === "video" || kind === "audio") return kind;
  throw new Error("该素材不能放入画布");
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() ? error.message.trim() : fallback;
}
