import { type Asset } from "@/mygo";
import type { ProjectAssetCommit } from "@/features/canvas/projectAssetPlacement";

export type SelectedNodeInfo = { nodeID: string; type: string; taskLocked?: boolean };
export type SelectionState = { kind: "folder" | "asset" | "prompt"; id: string };
export type MoveTarget = {
  kind: "folder" | "asset" | "prompt";
  id: string;
  name: string;
  currentFolderID: string;
};
export type ProjectAssetDropHandler = (
  asset: Asset,
  nodeID: string | undefined,
  point: { x: number; y: number },
  onCommitted?: ProjectAssetCommit,
) => Promise<void>;
