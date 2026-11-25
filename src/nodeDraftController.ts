import type { Asset, NodeDraft } from "./mygo";
import {
  cloneDraft,
  mergeUndoReferences,
  referencesDiffer,
} from "./draftHelpers";
import { isRevisionConflict } from "./errorMessages";

export interface DraftSaveFailure {
  draft: NodeDraft;
  error: string;
}

export interface DraftControllerSnapshot {
  version: number;
  confirmedDraft?: NodeDraft;
  pendingDraft?: NodeDraft;
  failedSave?: DraftSaveFailure;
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
  saveAttempts: number;
  lastExpectedRevision: number;
}

export interface DraftUndoEntry {
  id: string;
  draft: NodeDraft;
  restoreNodeReferences: boolean;
  fromServerApply?: boolean;
  coupledToken?: string;
  appliedRevision?: number;
  editSeqAtApply?: number;
}

export interface DraftEditOptions {
  accepts?: (base: NodeDraft) => boolean;
  rebase?: (planned: NodeDraft, latest: NodeDraft) => NodeDraft;
  referencesEdited?:
    | boolean
    | ((previous: NodeDraft, next: NodeDraft) => boolean);
  restoreNodeReferences?: boolean;
  onApplied?: (applied: NodeDraft, previous: NodeDraft) => void;
}

interface ApplyServerDraftOptions {
  preserveCoupledUndo?: boolean;
  skipLocalFlush?: boolean;
  activeUndo?: Promise<unknown>;
}

interface DraftControllerDependencies {
  load: (nodeID: string) => Promise<NodeDraft>;
  save: (nodeID: string, draft: NodeDraft) => Promise<NodeDraft>;
  refreshView: (nodeID: string, draft: NodeDraft) => Promise<NodeDraft>;
  deleteAsset: (assetID: string) => Promise<void>;
  onChange: () => void;
  isLive: () => boolean;
}

export class NodeDraftController {
  readonly nodeID: string;

  private readonly dependencies: DraftControllerDependencies;
  private confirmedDraft?: NodeDraft;
  private pendingDraft?: NodeDraft;
  private failedSave?: DraftSaveFailure;
  private saving = false;
  private pendingCount = 0;
  private queueEpoch = 0;
  private localEditSeq = 0;
  private pendingReferencesEdited = false;
  private skippedRefresh = false;
  private undoEpoch = 0;
  private refreshEpoch = 0;
  private promptEpoch = 0;
  private conflictEpoch = 0;
  private conflictNotice = "";
  private undoStack: DraftUndoEntry[] = [];
  private lastAppliedEntryID?: string;
  private applyNotice = "";
  private nextUndoEntry = 0;
  private saveAttempts = 0;
  private lastExpectedRevision = 0;
  private version = 0;
  private disposed = false;
  private activeDrain: Promise<void> | null = null;
  private serverApply: Promise<void> = Promise.resolve();
  private editQueue: Promise<void> = Promise.resolve();
  private pendingEditCount = 0;
  private readonly pendingEdits = new Set<Promise<unknown>>();
  private readonly activeUndos = new Set<Promise<unknown>>();
  private activeServerMutation: Promise<void> | null = null;
  private serverApplySeq = 0;
  private activeConflict: Promise<void> | null = null;
  private serverMutation = false;
  private undoQueue: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private readonly inFlightUploads = new Map<string, { kind: string }>();
  private readonly pendingUploads = new Map<string, number>();
  private nextUpload = 0;

  constructor(nodeID: string, dependencies: DraftControllerDependencies) {
    this.nodeID = nodeID;
    this.dependencies = dependencies;
  }

  get snapshot(): DraftControllerSnapshot {
    return {
      version: this.version,
      confirmedDraft: this.confirmedDraft,
      pendingDraft: this.pendingDraft,
      failedSave: this.failedSave,
      planning: this.pendingEditCount > 0,
      saving: this.saving,
      pendingCount: this.pendingCount,
      localEditSeq: this.localEditSeq,
      undoEpoch: this.undoEpoch,
      refreshEpoch: this.refreshEpoch,
      promptEpoch: this.promptEpoch,
      conflictNotice: this.conflictNotice,
      applyNotice: this.applyNotice,
      canUndo: this.undoStack.length > 0,
      saveAttempts: this.saveAttempts,
      lastExpectedRevision: this.lastExpectedRevision,
    };
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  hasDraft() {
    return Boolean(this.confirmedDraft || this.pendingDraft);
  }

  effectiveDraft() {
    return (
      this.failedSave?.draft ?? this.pendingDraft ?? this.confirmedDraft
    );
  }

  initialize(draft: NodeDraft) {
    if (this.confirmedDraft || this.pendingDraft) {
      if (this.canRefresh()) {
        this.confirmedDraft = cloneDraft(draft);
        this.pendingDraft = cloneDraft(draft);
        this.notify();
      }
      return;
    }
    this.confirmedDraft = cloneDraft(draft);
    this.pendingDraft = cloneDraft(draft);
    this.notify();
  }

  canRefresh() {
    return (
      !this.failedSave &&
      this.pendingCount === 0 &&
      this.pendingEditCount === 0 &&
      !this.saving
    );
  }

  deferRefresh() {
    this.skippedRefresh = true;
    this.notify();
  }

  syncFromServer(draft: NodeDraft) {
    if (!this.canRefresh()) return false;
    const promptChanged = draft.prompt !== this.confirmedDraft?.prompt;
    this.confirmedDraft = cloneDraft(draft);
    this.pendingDraft = cloneDraft(draft);
    this.failedSave = undefined;
    this.pendingReferencesEdited = false;
    this.skippedRefresh = false;
    if (promptChanged) this.promptEpoch += 1;
    this.notify();
    return true;
  }

  editDraft(draft: NodeDraft, referencesEdited = false) {
    if (this.disposed) return;
    this.lastAppliedEntryID = undefined;
    this.localEditSeq += 1;
    this.pendingCount += 1;
    this.pendingDraft = cloneDraft(draft);
    if (referencesEdited) this.pendingReferencesEdited = true;
    this.conflictNotice = "";
    if (this.failedSave) {
      this.failedSave = {
        draft: cloneDraft(this.pendingDraft),
        error: this.failedSave.error,
      };
      this.notify();
      return;
    }
    this.notify();
    this.startDrain();
  }

  enqueueDraftEdit(
    plan: (base: NodeDraft) => Promise<NodeDraft>,
    options: DraftEditOptions = {},
  ): Promise<NodeDraft | undefined> {
    if (this.disposed) return Promise.resolve(undefined);
    return this.runQueuedDraftWork(async (epoch, isStale) => {
      while (true) {
        if (this.activeConflict) await this.activeConflict;
        if (this.activeServerMutation) {
          await this.activeServerMutation;
        }
        if (isStale()) return undefined;
        const seqBefore = this.serverApplySeq;
        const base = this.effectiveDraft();
        if (!base) return undefined;
        if (options.accepts && !options.accepts(cloneDraft(base))) {
          return undefined;
        }
        let planned: NodeDraft;
        try {
          planned = await plan(cloneDraft(base));
        } catch (cause) {
          if (this.activeConflict) await this.activeConflict;
          if (this.activeServerMutation) {
            await this.activeServerMutation;
          }
          if (isStale()) return undefined;
          throw cause;
        }
        if (this.activeConflict) await this.activeConflict;
        if (this.activeServerMutation) {
          await this.activeServerMutation;
        }
        if (isStale()) return undefined;
        if (this.serverApplySeq !== seqBefore) continue;
        const latest = this.effectiveDraft();
        if (!latest) return undefined;
        if (options.accepts && !options.accepts(cloneDraft(latest))) {
          return undefined;
        }
        const next = options.rebase
          ? options.rebase(cloneDraft(planned), cloneDraft(latest))
          : {
              ...cloneDraft(planned),
              revision: latest.revision,
              expected_revision: latest.expected_revision,
              prompt: latest.prompt,
            };
        let referencesEdited: boolean;
        if (options.referencesEdited === undefined) {
          referencesEdited = referencesDiffer(
            latest.references,
            next.references,
          );
        } else if (
          typeof options.referencesEdited === "function"
        ) {
          referencesEdited = options.referencesEdited(latest, next);
        } else {
          referencesEdited = options.referencesEdited;
        }
        this.recordLocalEdit(
          latest,
          next,
          referencesEdited,
          options.restoreNodeReferences ?? false,
        );
        options.onApplied?.(cloneDraft(next), cloneDraft(latest));
        return cloneDraft(next);
      }
    });
  }

  async retry(): Promise<void> {
    await this.waitForDraftEdits();
    if (!this.failedSave || this.disposed) return;
    this.failedSave = undefined;
    this.pendingCount = Math.max(1, this.pendingCount);
    this.notify();
    await this.startDrain();
    const failure = this.failedSave as DraftSaveFailure | undefined;
    if (failure) {
      throw new Error(failure.error);
    }
  }

  async discard(): Promise<void> {
    if (this.disposed) return;
    this.queueEpoch += 1;
    this.pendingCount = 0;
    this.failedSave = undefined;
    this.pendingReferencesEdited = false;
    this.undoEpoch += 1;
    this.clearUndoHistory();
    this.pendingDraft = this.confirmedDraft
      ? cloneDraft(this.confirmedDraft)
      : undefined;
    await this.cleanupPendingUploads(this.confirmedDraft);
    this.skippedRefresh = false;
    this.refreshEpoch += 1;
    this.notify();
  }

  async flush(): Promise<void> {
    const conflictBefore = this.conflictEpoch;
    await this.serverApply;
    await this.flushLocal(conflictBefore);
  }

  private async waitForQueuedEdits(): Promise<void> {
    let firstRejection: PromiseRejectedResult | undefined;
    while (this.pendingEdits.size > 0) {
      const results = await Promise.allSettled([...this.pendingEdits]);
      for (const result of results) {
        if (result.status === "rejected" && !firstRejection) {
          firstRejection = result;
        }
      }
    }
    if (firstRejection) throw firstRejection.reason;
  }

  private async waitForDraftEdits(
    excludeUndo?: Promise<unknown>,
  ): Promise<void> {
    let firstRejection: PromiseRejectedResult | undefined;
    while (true) {
      const pending = [...this.pendingEdits];
      for (const undo of this.activeUndos) {
        if (undo !== excludeUndo) pending.push(undo);
      }
      if (pending.length === 0) break;
      const results = await Promise.allSettled(pending);
      for (const result of results) {
        if (result.status === "rejected" && !firstRejection) {
          firstRejection = result;
        }
      }
    }
    if (firstRejection) throw firstRejection.reason;
  }

  private hasPendingDraftWork(excludeUndo?: Promise<unknown>) {
    if (this.pendingEdits.size > 0) return true;
    for (const undo of this.activeUndos) {
      if (undo !== excludeUndo) return true;
    }
    return false;
  }

  private async awaitServerBarriers(isStale: () => boolean) {
    if (this.activeConflict) await this.activeConflict;
    if (this.activeServerMutation) {
      await this.activeServerMutation;
    }
    return !isStale();
  }

  private runQueuedDraftWork<Value>(
    work: (epoch: number, isStale: () => boolean) => Promise<Value>,
    epoch = this.queueEpoch,
  ): Promise<Value> {
    this.pendingEditCount += 1;
    this.notify();
    let result!: Promise<Value>;
    result = this.editQueue
      .catch(() => {})
      .then(async () => {
        try {
          if (this.activeConflict) await this.activeConflict;
          if (this.activeServerMutation) {
            await this.activeServerMutation;
          }
          return await work(
            epoch,
            () => this.disposed || epoch !== this.queueEpoch,
          );
        } finally {
          this.pendingEdits.delete(result);
          this.finishDraftWork();
        }
      });
    this.pendingEdits.add(result);
    this.editQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private finishDraftWork() {
    this.pendingEditCount = Math.max(0, this.pendingEditCount - 1);
    if (
      this.pendingEditCount === 0 &&
      this.skippedRefresh &&
      this.canRefresh()
    ) {
      this.skippedRefresh = false;
      this.refreshEpoch += 1;
    }
    this.notify();
  }

  private async flushLocal(
    conflictBefore = this.conflictEpoch,
    excludeUndo?: Promise<unknown>,
  ): Promise<void> {
    const throwIfConflicted = () => {
      if (this.conflictEpoch === conflictBefore) return;
      throw new Error(
        this.conflictNotice ||
          "检测到草稿版本冲突，已刷新为最新保存版本",
      );
    };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await this.waitForDraftEdits(excludeUndo);
      throwIfConflicted();
      await this.activeDrain;
      throwIfConflicted();
      if (this.failedSave) {
        await this.retry();
      }
      throwIfConflicted();
      if (
        !this.failedSave &&
        this.pendingCount === 0 &&
        !this.hasPendingDraftWork(excludeUndo) &&
        !this.saving
      ) {
        return;
      }
      await this.startDrain();
    }
    throwIfConflicted();
    if (this.failedSave) throw new Error(this.failedSave.error);
    if (
      this.pendingCount > 0 ||
      this.hasPendingDraftWork(excludeUndo) ||
      this.saving
    ) {
      throw new Error("节点草稿仍有未保存的变更");
    }
  }

  applyServerDraft(
    execute: (
      expectedRevision: number,
      baseDraft: NodeDraft,
      editSeqBefore: number,
    ) => Promise<NodeDraft>,
    options: ApplyServerDraftOptions = {},
  ): Promise<NodeDraft> {
    if (!options.preserveCoupledUndo) {
      this.lastAppliedEntryID = undefined;
    }
    let resolveResult!: (draft: NodeDraft) => void;
    let rejectResult!: (cause: unknown) => void;
    const result = new Promise<NodeDraft>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    this.serverApply = this.serverApply
      .catch(() => {})
      .then(async () => {
        try {
          resolveResult(await this.performServerDraft(execute, options));
        } catch (cause) {
          rejectResult(cause);
        }
      });
    return result;
  }

  recordLocalEdit(
    previous: NodeDraft,
    next: NodeDraft,
    referencesEdited = false,
    restoreNodeReferences = referencesEdited,
  ) {
    if (this.disposed) return;
    this.undoStack.push({
      id: this.nextUndoEntryID(),
      draft: cloneDraft(previous),
      restoreNodeReferences,
    });
    this.editDraft(next, referencesEdited);
  }

  async applyVersionConfig(
    execute: (
      expectedRevision: number,
      baseDraft: NodeDraft,
    ) => Promise<{ draft: NodeDraft; notice: string }>,
    options: { coupledToken?: string } = {},
  ): Promise<{
    draft: NodeDraft;
    appliedRevision: number;
    notice: string;
    coupledTracked: boolean;
  }> {
    let baseDraft: NodeDraft | undefined;
    let editSeqBefore = 0;
    let result:
      | { draft: NodeDraft; notice: string }
      | undefined;
    await this.applyServerDraft(
      async (expectedRevision, base, sequence) => {
        baseDraft = cloneDraft(base);
        editSeqBefore = sequence;
        result = await execute(expectedRevision, base);
        return result.draft;
      },
    );
    if (!result || !baseDraft) {
      throw new Error("版本配置未返回草稿");
    }
    const entryID = this.nextUndoEntryID();
    let coupledTracked = false;
    if (this.localEditSeq === editSeqBefore) {
      this.undoStack.push({
        id: entryID,
        draft: baseDraft,
        restoreNodeReferences: false,
        fromServerApply: true,
        coupledToken: options.coupledToken,
        appliedRevision: result.draft.revision,
        editSeqAtApply: editSeqBefore,
      });
      this.lastAppliedEntryID = entryID;
      coupledTracked = true;
    }
    this.applyNotice = result.notice;
    this.notify();
    return {
      draft: cloneDraft(result.draft),
      appliedRevision: result.draft.revision,
      notice: result.notice,
      coupledTracked,
    };
  }

  undoDockEdit(): Promise<{ undone: boolean; error?: string }> {
    if (this.disposed) return Promise.resolve({ undone: false });
    const epoch = this.queueEpoch;
    this.pendingEditCount += 1;
    this.notify();
    let result!: Promise<{ undone: boolean; error?: string }>;
    result = this.undoQueue
      .catch(() => {})
      .then(async () => {
        try {
          return await this.performUndoDockEdit(epoch, result);
        } finally {
          this.activeUndos.delete(result);
          this.finishDraftWork();
        }
      });
    this.activeUndos.add(result);
    this.undoQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async performUndoDockEdit(
    epoch: number,
    activeUndo: Promise<unknown>,
  ): Promise<{
    undone: boolean;
    error?: string;
  }> {
    await this.waitForQueuedEdits();
    if (
      !(await this.awaitServerBarriers(
        () => this.disposed || epoch !== this.queueEpoch,
      ))
    ) {
      return { undone: false };
    }
    const entry = this.undoStack[this.undoStack.length - 1];
    if (!entry) return { undone: false };
    if (entry.fromServerApply) {
      try {
        await this.applyServerDraft(
          async (expectedRevision, baseDraft) => {
            const references = mergeUndoReferences(
              entry.draft.references,
              baseDraft.references,
              entry.restoreNodeReferences,
            );
            return this.dependencies.save(this.nodeID, {
              ...cloneDraft(entry.draft),
              expected_revision: expectedRevision,
              references,
            });
          },
          { preserveCoupledUndo: true, activeUndo },
        );
      } catch (cause) {
        return { undone: false, error: errorMessage(cause) };
      }
      if (this.undoStack[this.undoStack.length - 1]?.id === entry.id) {
        this.undoStack.pop();
      }
      if (this.lastAppliedEntryID === entry.id) {
        this.lastAppliedEntryID = undefined;
      }
      this.applyNotice = "";
      this.notify();
      return { undone: true };
    }

    return this.runQueuedDraftWork(async (_qEpoch, isStale) => {
      while (true) {
        if (!(await this.awaitServerBarriers(isStale))) {
          return { undone: false };
        }
        const currentEntry = this.undoStack[this.undoStack.length - 1];
        if (currentEntry?.id !== entry.id) {
          return { undone: false };
        }
        const seqBefore = this.serverApplySeq;
        const live = this.effectiveDraft();
        if (!live) return { undone: false };
        const mergedDraft = {
          ...cloneDraft(currentEntry.draft),
          prompt: live.prompt,
          references: mergeUndoReferences(
            currentEntry.draft.references,
            live.references,
            currentEntry.restoreNodeReferences,
          ),
        };
        let refreshed: NodeDraft;
        try {
          refreshed = await this.dependencies.refreshView(
            this.nodeID,
            cloneDraft(mergedDraft),
          );
        } catch (cause) {
          if (!(await this.awaitServerBarriers(isStale))) {
            return { undone: false };
          }
          return {
            undone: false,
            error: errorMessage(cause),
          };
        }
        if (!(await this.awaitServerBarriers(isStale))) {
          return { undone: false };
        }
        if (this.serverApplySeq !== seqBefore) continue;
        if (
          this.undoStack[this.undoStack.length - 1]?.id !==
          currentEntry.id
        ) {
          return { undone: false };
        }
        this.undoStack.pop();
        const latest = this.effectiveDraft();
        if (!latest) return { undone: false };
        const latestReferences = latest.references;
        const nextDraft = {
          ...cloneDraft(refreshed),
          revision: latest.revision,
          expected_revision: latest.expected_revision,
          prompt: latest.prompt,
        };
        this.editDraft(
          nextDraft,
          currentEntry.restoreNodeReferences ||
            referencesDiffer(latestReferences, nextDraft.references),
        );
        return { undone: true };
      }
    }, epoch);
  }

  async tryUndoCoupledApply(coupledToken: string): Promise<{
    reverted: boolean;
    skippedDueToIndependentEdit: boolean;
    error?: string;
  }> {
    await this.waitForDraftEdits();
    if (this.disposed) {
      return {
        reverted: false,
        skippedDueToIndependentEdit: true,
      };
    }
    if (!this.coupledUndoEntry(coupledToken)) {
      return {
        reverted: false,
        skippedDueToIndependentEdit: true,
      };
    }
    let undoneEntry: DraftUndoEntry | undefined;
    let savedDraft: NodeDraft | undefined;
    try {
      savedDraft = await this.applyServerDraft(
        async (expectedRevision, baseDraft) => {
          const entry = this.coupledUndoEntry(coupledToken);
          if (!entry) throw coupledUndoSkip;
          undoneEntry = entry;
          const references = mergeUndoReferences(
            entry.draft.references,
            baseDraft.references,
            false,
          );
          return this.dependencies.save(this.nodeID, {
            ...cloneDraft(entry.draft),
            expected_revision: expectedRevision,
            references,
          });
        },
        {
          preserveCoupledUndo: true,
          skipLocalFlush: true,
        },
      );
    } catch (cause) {
      if (cause === coupledUndoSkip) {
        return {
          reverted: false,
          skippedDueToIndependentEdit: true,
        };
      }
      return {
        reverted: false,
        skippedDueToIndependentEdit: false,
        error: errorMessage(cause),
      };
    }
    if (
      undoneEntry &&
      this.undoStack[this.undoStack.length - 1]?.id === undoneEntry.id
    ) {
      this.undoStack.pop();
    }
    const previousEntry = this.undoStack[this.undoStack.length - 1];
    if (
      savedDraft &&
      previousEntry?.coupledToken &&
      previousEntry.editSeqAtApply === this.localEditSeq
    ) {
      previousEntry.appliedRevision = savedDraft.revision;
      this.lastAppliedEntryID = previousEntry.id;
    } else {
      this.lastAppliedEntryID = undefined;
    }
    this.applyNotice = "";
    this.notify();
    return {
      reverted: true,
      skippedDueToIndependentEdit: false,
    };
  }

  setApplyNotice(notice: string) {
    if (this.applyNotice === notice) return;
    this.applyNotice = notice;
    this.notify();
  }

  clearApplyNotice() {
    if (!this.applyNotice) return;
    this.applyNotice = "";
    this.notify();
  }

  beginUpload(kind: string) {
    const token = `${this.nodeID}:upload:${++this.nextUpload}`;
    this.inFlightUploads.set(token, { kind });
    this.notify();
    return token;
  }

  cancelUpload(token: string) {
    if (this.inFlightUploads.delete(token)) this.notify();
  }

  reservedKinds() {
    const reserved: Record<string, number> = {};
    for (const { kind } of this.inFlightUploads.values()) {
      reserved[kind] = (reserved[kind] ?? 0) + 1;
    }
    return reserved;
  }

  async commitUploadedAsset(
    token: string,
    asset: Asset,
    build: (base: NodeDraft) => NodeDraft,
  ) {
    await this.runQueuedDraftWork(async (_epoch, isStale) => {
      this.inFlightUploads.delete(token);
      if (isStale()) {
        await this.dependencies.deleteAsset(asset.id).catch(() => {});
        this.notify();
        throw new Error(
          this.disposed ? "节点草稿已释放" : "节点草稿已重置",
        );
      }
      let next: NodeDraft;
      try {
        const base = this.effectiveDraft();
        if (!base) throw new Error("节点草稿尚未加载");
        next = build(cloneDraft(base));
        if (!this.dependencies.isLive()) {
          throw new Error("节点已删除");
        }
      } catch (cause) {
        await this.dependencies.deleteAsset(asset.id).catch(() => {});
        this.notify();
        throw cause;
      }
      this.pendingUploads.set(
        asset.id,
        (this.pendingUploads.get(asset.id) ?? 0) + 1,
      );
      this.editDraft(next, true);
    });
  }

  reset(draft: NodeDraft) {
    this.queueEpoch += 1;
    this.confirmedDraft = cloneDraft(draft);
    this.pendingDraft = cloneDraft(draft);
    this.failedSave = undefined;
    this.pendingCount = 0;
    this.pendingReferencesEdited = false;
    this.skippedRefresh = false;
    this.undoEpoch += 1;
    this.clearUndoHistory();
    this.refreshEpoch += 1;
    void this.cleanupPendingUploads(draft);
    this.notify();
  }

  dispose() {
    this.disposed = true;
    this.queueEpoch += 1;
    this.listeners.clear();
  }

  private startDrain() {
    if (this.serverMutation) {
      return this.serverApply;
    }
    if (this.activeDrain || this.disposed) return this.activeDrain ?? Promise.resolve();
    this.activeDrain = this.drain().finally(() => {
      this.activeDrain = null;
      if (
        !this.disposed &&
        !this.failedSave &&
        this.pendingCount > 0
      ) {
        this.startDrain();
      }
    });
    return this.activeDrain;
  }

  private async performServerDraft(
    execute: (
      expectedRevision: number,
      baseDraft: NodeDraft,
      editSeqBefore: number,
    ) => Promise<NodeDraft>,
    options: ApplyServerDraftOptions,
  ): Promise<NodeDraft> {
    if (this.disposed) throw new Error("节点草稿已释放");
    if (!options.skipLocalFlush) {
      await this.flushLocal(this.conflictEpoch, options.activeUndo);
    } else {
      await this.waitForDraftEdits(options.activeUndo);
    }
    if (this.disposed) throw new Error("节点草稿已释放");
    if (!this.confirmedDraft) {
      const loaded = await this.dependencies.load(this.nodeID);
      if (this.disposed) throw new Error("节点草稿已释放");
      this.confirmedDraft = cloneDraft(loaded);
      this.pendingDraft = cloneDraft(loaded);
      this.pendingCount = 0;
      this.pendingReferencesEdited = false;
      this.failedSave = undefined;
      this.lastExpectedRevision = loaded.revision;
      this.notify();
    }
    const baseDraft = this.pendingDraft ?? this.confirmedDraft;
    if (!baseDraft) throw new Error("节点草稿尚未加载");
    const editSeqBefore = this.localEditSeq;
    const refsEditedBefore = this.pendingReferencesEdited;
    let resolveMutation!: () => void;
    const mutation = new Promise<void>((resolve) => {
      resolveMutation = resolve;
    });
    this.activeServerMutation = mutation;
    this.serverMutation = true;
    this.saving = true;
    this.notify();
    try {
      let saved: NodeDraft;
      try {
        this.lastExpectedRevision = baseDraft.revision;
        this.saveAttempts += 1;
        this.notify();
        saved = await execute(
          baseDraft.revision,
          cloneDraft(baseDraft),
          editSeqBefore,
        );
        this.serverApplySeq += 1;
      } catch (cause) {
        const error = errorMessage(cause);
        this.serverMutation = false;
        this.saving = false;
        if (cause === coupledUndoSkip) {
          this.notify();
          throw cause;
        }
        if (isRevisionConflict(error)) {
          await this.handleConflict(error);
          this.notify();
          throw new Error(
            this.conflictNotice ||
              "检测到草稿版本冲突，已刷新为最新保存版本",
          );
        }
        if (this.skippedRefresh && this.pendingCount === 0) {
          this.skippedRefresh = false;
          this.refreshEpoch += 1;
        }
        this.notify();
        if (!this.disposed && !this.failedSave && this.pendingCount > 0) {
          this.startDrain();
        }
        throw cause;
      }
      this.serverMutation = false;
      this.saving = false;
      if (this.disposed) throw new Error("节点草稿已释放");
      this.confirmedDraft = cloneDraft(saved);
      this.failedSave = undefined;
      this.conflictNotice = "";
      this.promptEpoch += 1;
      if (this.skippedRefresh) {
        this.skippedRefresh = false;
        this.refreshEpoch += 1;
      }
      this.releaseUploadedReferences(saved);
      if (this.localEditSeq === editSeqBefore) {
        this.pendingDraft = cloneDraft(saved);
        this.pendingCount = 0;
        this.pendingReferencesEdited = false;
      } else if (this.pendingDraft) {
        this.pendingDraft = {
          ...cloneDraft(this.pendingDraft),
          revision: saved.revision,
          expected_revision: saved.revision,
          references:
            this.pendingReferencesEdited && !refsEditedBefore
              ? cloneDraft(this.pendingDraft).references
              : cloneDraft(saved).references,
        };
        this.pendingCount = Math.max(1, this.pendingCount);
        this.startDrain();
      }
      this.notify();
      return saved;
    } finally {
      this.serverMutation = false;
      if (this.activeServerMutation === mutation) {
        this.activeServerMutation = null;
        resolveMutation();
      }
    }
  }

  private async drain() {
    if (this.saving || this.failedSave || this.disposed) return;
    this.saving = true;
    this.notify();
    try {
      while (
        !this.disposed &&
        !this.failedSave &&
        this.pendingDraft &&
        this.pendingCount > 0
      ) {
        const epoch = this.queueEpoch;
        const editSeq = this.localEditSeq;
        const base = this.confirmedDraft;
        const request = cloneDraft(this.pendingDraft);
        request.expected_revision = base?.revision ?? 0;
        if (base && !this.pendingReferencesEdited) {
          request.references = cloneDraft(base).references;
        }
        let saved: NodeDraft;
        try {
          this.saveAttempts += 1;
          this.lastExpectedRevision = request.expected_revision;
          this.notify();
          saved = await this.dependencies.save(this.nodeID, request);
        } catch (cause) {
          if (epoch !== this.queueEpoch || this.disposed) return;
          const error = errorMessage(cause);
          if (isRevisionConflict(error)) {
            await this.handleConflict(error);
            return;
          }
          this.failedSave = {
            draft: cloneDraft(this.pendingDraft),
            error,
          };
          return;
        }
        if (epoch !== this.queueEpoch || this.disposed) return;
        this.confirmedDraft = cloneDraft(saved);
        this.releaseUploadedReferences(saved);
        if (editSeq === this.localEditSeq) {
          this.pendingDraft = cloneDraft(saved);
          this.pendingCount = 0;
          this.pendingReferencesEdited = false;
        } else {
          this.pendingCount = Math.max(0, this.pendingCount - 1);
          if (this.pendingDraft) {
            this.pendingDraft.revision = saved.revision;
            this.pendingDraft.expected_revision = saved.revision;
          }
        }
        this.failedSave = undefined;
        if (this.skippedRefresh) {
          this.skippedRefresh = false;
          this.refreshEpoch += 1;
        }
        this.notify();
      }
    } finally {
      this.saving = false;
      this.notify();
    }
  }

  private async handleConflict(error: string) {
    this.conflictEpoch += 1;
    this.queueEpoch += 1;
    this.pendingCount = 0;
    this.failedSave = undefined;
    this.pendingReferencesEdited = false;
    this.undoEpoch += 1;
    this.clearUndoHistory();
    let resolveConflict!: () => void;
    const conflict = new Promise<void>((resolve) => {
      resolveConflict = resolve;
    });
    this.activeConflict = conflict;
    try {
      const latest = await this.dependencies.load(this.nodeID);
      this.queueEpoch += 1;
      this.confirmedDraft = cloneDraft(latest);
      this.pendingDraft = cloneDraft(latest);
      await this.cleanupPendingUploads(latest);
      this.conflictNotice =
        "检测到草稿版本冲突，已刷新为最新保存版本";
      this.skippedRefresh = false;
      this.refreshEpoch += 1;
    } catch (cause) {
      if (this.pendingDraft) {
        this.failedSave = {
          draft: cloneDraft(this.pendingDraft),
          error: `${error}: ${errorMessage(cause)}`,
        };
      } else {
        this.conflictNotice = `${error}: ${errorMessage(cause)}`;
      }
    } finally {
      if (this.activeConflict === conflict) {
        this.activeConflict = null;
        resolveConflict();
      }
    }
    this.notify();
  }

  private releaseUploadedReferences(draft: NodeDraft) {
    for (const slot of draft.references) {
      if (slot.kind !== "independent_asset" || !slot.asset_id) continue;
      const count = this.pendingUploads.get(slot.asset_id) ?? 0;
      if (count <= 1) this.pendingUploads.delete(slot.asset_id);
      else this.pendingUploads.set(slot.asset_id, count - 1);
    }
  }

  private async cleanupPendingUploads(keep: NodeDraft | undefined) {
    const retained = new Set(
      (keep?.references ?? [])
        .filter((slot) => slot.kind === "independent_asset")
        .map((slot) => slot.asset_id),
    );
    const removable = [...this.pendingUploads.keys()].filter(
      (assetID) => !retained.has(assetID),
    );
    this.pendingUploads.clear();
    await Promise.all(
      removable.map((assetID) =>
        this.dependencies.deleteAsset(assetID).catch(() => {}),
      ),
    );
  }

  private notify() {
    if (this.disposed) return;
    this.version += 1;
    this.dependencies.onChange();
    for (const listener of this.listeners) listener();
  }

  private nextUndoEntryID() {
    return `${this.nodeID}:undo:${++this.nextUndoEntry}`;
  }

  private coupledUndoEntry(coupledToken: string) {
    const entry = this.undoStack[this.undoStack.length - 1];
    if (
      !entry ||
      entry.coupledToken !== coupledToken ||
      entry.id !== this.lastAppliedEntryID ||
      this.localEditSeq !== entry.editSeqAtApply ||
      this.confirmedDraft?.revision !== entry.appliedRevision ||
      this.failedSave ||
      this.pendingCount !== 0
    ) {
      return undefined;
    }
    return entry;
  }

  private clearUndoHistory() {
    this.undoStack = [];
    this.lastAppliedEntryID = undefined;
    this.applyNotice = "";
  }

}

const coupledUndoSkip = Symbol("coupledUndoSkip");

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "节点草稿保存失败";
}
