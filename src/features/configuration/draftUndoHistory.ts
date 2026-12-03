import type { NodeDraft } from "@/mygo";
import { cloneDraft } from "./draftHelpers";

export interface DraftUndoEntry {
  id: string;
  draft: NodeDraft;
  restoreNodeReferences: boolean;
  fromServerApply?: boolean;
  coupledToken?: string;
  appliedRevision?: number;
  editSeqAtApply?: number;
}

export interface FailedDraftUndo {
  entryID: string;
  error: string;
  coupledToken?: string;
}

export interface CoupledUndoLookup {
  coupledToken: string;
  localEditSeq: number;
  confirmedRevision?: number;
  hasFailedSave: boolean;
  pendingCount: number;
}

export interface ServerApplyUndoParams {
  draft: NodeDraft;
  coupledToken?: string;
  appliedRevision: number;
  editSeqAtApply: number;
}

/**
 * 维护节点配置草稿的撤销栈、历史版本应用联动标识与版本撤销失败状态
 */
export class DraftUndoHistory {
  private readonly nodeID: string;
  private stack: DraftUndoEntry[] = [];
  private lastAppliedEntryID?: string;
  private failedState?: FailedDraftUndo;
  private notice = "";
  private epoch = 0;
  private nextEntry = 0;

  constructor(nodeID: string) {
    this.nodeID = nodeID;
  }

  get undoEpoch(): number {
    return this.epoch;
  }

  get canUndo(): boolean {
    return this.stack.length > 0;
  }

  get applyNotice(): string {
    return this.notice;
  }

  get failedUndo(): FailedDraftUndo | undefined {
    return this.failedState;
  }

  get failedUndoError(): string | undefined {
    return this.failedState?.error;
  }

  top(): DraftUndoEntry | undefined {
    return this.stack[this.stack.length - 1];
  }

  pushLocal(draft: NodeDraft, restoreNodeReferences: boolean): DraftUndoEntry {
    const entry: DraftUndoEntry = {
      id: this.nextEntryID(),
      draft: cloneDraft(draft),
      restoreNodeReferences,
    };
    this.stack.push(entry);
    return entry;
  }

  pushServerApply(params: ServerApplyUndoParams): DraftUndoEntry {
    const entry: DraftUndoEntry = {
      id: this.nextEntryID(),
      draft: cloneDraft(params.draft),
      restoreNodeReferences: false,
      fromServerApply: true,
      coupledToken: params.coupledToken,
      appliedRevision: params.appliedRevision,
      editSeqAtApply: params.editSeqAtApply,
    };
    this.stack.push(entry);
    this.lastAppliedEntryID = entry.id;
    return entry;
  }

  invalidateCoupledLink(): void {
    this.lastAppliedEntryID = undefined;
  }

  popIfTop(entryID: string): boolean {
    const current = this.top();
    if (!current || current.id !== entryID) return false;
    this.stack.pop();
    if (this.lastAppliedEntryID === entryID) {
      this.lastAppliedEntryID = undefined;
    }
    if (this.failedState?.entryID === entryID) {
      this.failedState = undefined;
    }
    return true;
  }

  resolveCoupledEntry(lookup: CoupledUndoLookup): DraftUndoEntry | undefined {
    const entry = this.top();
    if (!entry || entry.coupledToken !== lookup.coupledToken) {
      return undefined;
    }
    return this.isUndoableApplication(entry, lookup) ? entry : undefined;
  }

  undoableApplicationToken(lookup: Omit<CoupledUndoLookup, "coupledToken">): string | undefined {
    const entry = this.top();
    if (!entry?.coupledToken || !this.isUndoableApplication(entry, lookup)) return undefined;
    return entry.coupledToken;
  }

  relinkPreviousCoupled(savedRevision: number, localEditSeq: number): void {
    const previousEntry = this.top();
    if (previousEntry?.coupledToken && previousEntry.editSeqAtApply === localEditSeq) {
      previousEntry.appliedRevision = savedRevision;
      this.lastAppliedEntryID = previousEntry.id;
    } else {
      this.lastAppliedEntryID = undefined;
    }
  }

  recordFailure(entryID: string, error: string, coupledToken?: string): boolean {
    if (this.top()?.id !== entryID) return false;
    this.failedState = { entryID, error, coupledToken };
    return true;
  }

  clearFailure(): boolean {
    if (!this.failedState) return false;
    this.failedState = undefined;
    return true;
  }

  throwIfFailed(): void {
    if (this.failedState) {
      throw new Error(this.failedState.error);
    }
  }

  setApplyNotice(notice: string): boolean {
    if (this.notice === notice) return false;
    this.notice = notice;
    return true;
  }

  clearApplyNotice(): boolean {
    if (!this.notice) return false;
    this.notice = "";
    return true;
  }

  reset(): void {
    this.epoch += 1;
    this.stack = [];
    this.lastAppliedEntryID = undefined;
    this.failedState = undefined;
    this.notice = "";
  }

  private nextEntryID(): string {
    return `${this.nodeID}:undo:${++this.nextEntry}`;
  }

  // 只有仍是顶层、已确认落盘且没有后续编辑或保存失败的服务端应用才可撤销
  private isUndoableApplication(
    entry: DraftUndoEntry,
    lookup: Omit<CoupledUndoLookup, "coupledToken">,
  ): boolean {
    return (
      entry.id === this.lastAppliedEntryID &&
      lookup.localEditSeq === entry.editSeqAtApply &&
      lookup.confirmedRevision === entry.appliedRevision &&
      !lookup.hasFailedSave &&
      lookup.pendingCount === 0
    );
  }
}
