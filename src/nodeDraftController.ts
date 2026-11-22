import type { Asset, NodeDraft } from "./mygo";
import { cloneDraft } from "./draftHelpers";

export interface DraftSaveFailure {
  draft: NodeDraft;
  error: string;
}

export interface DraftControllerSnapshot {
  version: number;
  confirmedDraft?: NodeDraft;
  pendingDraft?: NodeDraft;
  failedSave?: DraftSaveFailure;
  saving: boolean;
  pendingCount: number;
  localEditSeq: number;
  undoEpoch: number;
  refreshEpoch: number;
  conflictNotice: string;
  saveAttempts: number;
  lastExpectedRevision: number;
}

interface DraftControllerDependencies {
  load: (nodeID: string) => Promise<NodeDraft>;
  save: (nodeID: string, draft: NodeDraft) => Promise<NodeDraft>;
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
  private conflictEpoch = 0;
  private conflictNotice = "";
  private saveAttempts = 0;
  private lastExpectedRevision = 0;
  private version = 0;
  private disposed = false;
  private activeDrain: Promise<void> | null = null;
  private serverApply: Promise<void> = Promise.resolve();
  private serverMutation = false;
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
      saving: this.saving,
      pendingCount: this.pendingCount,
      localEditSeq: this.localEditSeq,
      undoEpoch: this.undoEpoch,
      refreshEpoch: this.refreshEpoch,
      conflictNotice: this.conflictNotice,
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
      !this.saving
    );
  }

  deferRefresh() {
    this.skippedRefresh = true;
    this.notify();
  }

  syncFromServer(draft: NodeDraft) {
    if (!this.canRefresh()) return false;
    this.confirmedDraft = cloneDraft(draft);
    this.pendingDraft = cloneDraft(draft);
    this.failedSave = undefined;
    this.pendingReferencesEdited = false;
    this.skippedRefresh = false;
    this.notify();
    return true;
  }

  editDraft(draft: NodeDraft, referencesEdited = false) {
    if (this.disposed) return;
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

  async retry(): Promise<void> {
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

  private async flushLocal(conflictBefore = this.conflictEpoch): Promise<void> {
    const throwIfConflicted = () => {
      if (this.conflictEpoch === conflictBefore) return;
      throw new Error(
        this.conflictNotice ||
          "检测到草稿版本冲突，已刷新为最新保存版本",
      );
    };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await this.activeDrain;
      throwIfConflicted();
      if (this.failedSave) {
        await this.retry();
      }
      throwIfConflicted();
      if (!this.failedSave && this.pendingCount === 0 && !this.saving) {
        return;
      }
      await this.startDrain();
    }
    throwIfConflicted();
    if (this.failedSave) throw new Error(this.failedSave.error);
    if (this.pendingCount > 0 || this.saving) {
      throw new Error("节点草稿仍有未保存的变更");
    }
  }

  applyServerDraft(
    execute: (
      expectedRevision: number,
      baseDraft: NodeDraft,
    ) => Promise<NodeDraft>,
  ): Promise<NodeDraft> {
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
          resolveResult(await this.performServerDraft(execute));
        } catch (cause) {
          rejectResult(cause);
        }
      });
    return result;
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
    this.inFlightUploads.delete(token);
    const base = this.pendingDraft ?? this.confirmedDraft;
    let next: NodeDraft;
    try {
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
    ) => Promise<NodeDraft>,
  ): Promise<NodeDraft> {
    if (this.disposed) throw new Error("节点草稿已释放");
    await this.flushLocal();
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
    this.serverMutation = true;
    this.saving = true;
    this.notify();
    let saved: NodeDraft;
    try {
      this.lastExpectedRevision = baseDraft.revision;
      this.saveAttempts += 1;
      this.notify();
      saved = await execute(
        baseDraft.revision,
        cloneDraft(baseDraft),
      );
    } catch (cause) {
      const error = errorMessage(cause);
      this.serverMutation = false;
      this.saving = false;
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
    try {
      const latest = await this.dependencies.load(this.nodeID);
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
}

function isRevisionConflict(message: string) {
  return /draft revision conflict|revision conflict/i.test(message);
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "节点草稿保存失败";
}
