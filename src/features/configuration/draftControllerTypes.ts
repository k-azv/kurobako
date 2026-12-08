import type { NodeDraft } from "@/mygo";
import { rawErrorMessage, translateConfigurationError } from "@/lib/errorMessages";

export type DraftEditMergeStrategy = "replace" | "input_mode_switch";

export interface DraftSaveFailure {
  draft: NodeDraft;
  error: string;
}

export interface DraftControllerSnapshot {
  version: number;
  confirmedDraft?: NodeDraft;
  pendingDraft?: NodeDraft;
  effectiveDraft?: NodeDraft;
  failedSave?: DraftSaveFailure;
  failedUndoError?: string;
  readonly hasFailure: boolean;
  readonly failureError?: string;
  planning: boolean;
  saving: boolean;
  pendingCount: number;
  localEditSeq: number;
  undoEpoch: number;
  refreshEpoch: number;
  promptEpoch: number;
  conflictNotice: string;
  applyNotice: string;
  canUndo: boolean;
  undoableApplicationToken?: string;
  saveAttempts: number;
  lastExpectedRevision: number;
}

export interface DraftEditOptions {
  accepts?: (base: NodeDraft) => boolean;
  mergeStrategy?: DraftEditMergeStrategy;
  restoreNodeReferences?: boolean;
}

export interface DraftRefreshToken {
  localEditSeq: number;
  serverApplySeq: number;
  resetEpoch: number;
  confirmedRevision: number;
}

export interface EditCheckpoint {
  localEditSeq: number;
  promptEditSeq: number;
  referenceEditSeq: number;
}

export interface ServerMutationLease {
  baseDraft: NodeDraft;
  checkpoint: EditCheckpoint;
  release: () => void;
}

export interface DraftControllerDependencies {
  load: (nodeID: string) => Promise<NodeDraft>;
  save: (nodeID: string, draft: NodeDraft) => Promise<NodeDraft>;
  refreshView: (nodeID: string, draft: NodeDraft) => Promise<NodeDraft>;
  deleteAsset: (assetID: string) => Promise<void>;
  onChange: () => void;
  isLive: () => boolean;
}

export const coupledUndoSkip = Symbol("coupledUndoSkip");

export const staleUndoSkip = Symbol("staleUndoSkip");

export class DraftPreviewChangedError extends Error {
  constructor() {
    super("草稿已更新，请重新确认覆盖内容");
    this.name = "DraftPreviewChangedError";
  }
}

export function isDraftPreviewConflict(cause: unknown): boolean {
  if (cause instanceof DraftPreviewChangedError) return true;
  return /draft revision conflict|revision conflict|草稿版本冲突/i.test(rawErrorMessage(cause));
}

export function errorMessage(error: unknown, fallback = "节点草稿保存失败"): string {
  return translateConfigurationError(error, fallback);
}
