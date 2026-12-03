import type { DraftControllerDependencies } from "./draftControllerTypes";
import { DraftSession } from "./draftSession";

export type {
  DraftControllerSnapshot,
  DraftEditMergeStrategy,
  DraftEditOptions,
  DraftRefreshToken,
  DraftSaveFailure,
  DraftPreviewChangedError,
} from "./draftControllerTypes";
export type { DraftUndoEntry } from "./draftUndoHistory";

export type NodeDraftController = Pick<
  DraftSession,
  | "nodeID"
  | "snapshot"
  | "getSnapshot"
  | "subscribe"
  | "hasDraft"
  | "effectiveDraft"
  | "initialize"
  | "captureRefreshToken"
  | "canRefresh"
  | "deferRefresh"
  | "scheduleRefreshRetry"
  | "syncFromServer"
  | "editDraft"
  | "enqueueDraftEdit"
  | "applyReferenceSlotEdit"
  | "retry"
  | "discard"
  | "flush"
  | "applyServerDraft"
  | "recordLocalEdit"
  | "applyVersionConfig"
  | "undoDockEdit"
  | "tryUndoCoupledApply"
  | "setApplyNotice"
  | "clearApplyNotice"
  | "beginUpload"
  | "cancelUpload"
  | "reservedKinds"
  | "authorizeUpload"
  | "commitUploadedAsset"
  | "reset"
  | "dispose"
>;

export const NodeDraftController: new (
  nodeID: string,
  dependencies: DraftControllerDependencies,
) => NodeDraftController = DraftSession;
