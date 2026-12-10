import type { SensorDescriptor, SensorOptions } from "@dnd-kit/core";
import {
  closestCenter,
  DndContext,
  DragOverlay,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  arrayMove,
  horizontalListSortingStrategy,
  SortableContext,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  memo,
  useCallback,
  useRef,
  useState,
  type Dispatch,
  type DragEvent as ReactDragEvent,
  type ReactElement,
  type RefObject,
  type SetStateAction,
} from "react";
import { createPortal } from "react-dom";
import { Divider } from "@/components/ui/divider";
import { AudioLines, Film, ImageIcon, Link, Plus, XIcon } from "@/components/ui/icons";
import { MediaFrame } from "@/components/ui/media-frame";
import { SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import {
  api,
  uploadPendingMedia,
  type Asset,
  type AssetItem,
  type NodeDraft,
  type PlanNodeDraftEditRequest,
  type ReferenceSlot,
} from "@/api/client";
import { enqueueEntityWrite } from "@/api/useEntityWriter";
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import { claimDomFileDrop } from "@/lib/fileDrop";
import {
  droppedMediaFromDataTransfer,
  hasDraggedFiles,
  isMediaKind,
  mediaKindFromFile,
  mediaKindFromPath,
  roleLabel,
} from "@/lib/mediaAssets";
import { ConfigurationSelect, formatConfigurationError } from "./ConfigurationControls";
import { adjustReservedKinds, referenceKindRejection } from "./draftFormHelpers";

const quotaKinds = ["image", "video", "audio"] as const;
type QuotaKind = (typeof quotaKinds)[number];

export const quotaIcons = {
  image: ImageIcon,
  video: Film,
  audio: AudioLines,
};

export const quotaLabels: Record<QuotaKind, string> = {
  image: "图片参考",
  video: "视频参考",
  audio: "音频参考",
};

const REFERENCE_ADMISSION_ERROR_NAME = "ReferenceAdmissionRejectionError";

function createReferenceAdmissionRejectionError(message: string): Error {
  const error = new Error(message);
  error.name = REFERENCE_ADMISSION_ERROR_NAME;
  return error;
}

export function isReferenceAdmissionRejectionError(error: unknown): boolean {
  return error instanceof Error && error.name === REFERENCE_ADMISSION_ERROR_NAME;
}

interface ReferenceSlotKeyEntry {
  id: string;
  identity: string;
}

export interface KeyedReferenceSlot extends ReferenceSlotKeyEntry {
  slot: ReferenceSlot;
  index: number;
}

export type ReferenceSlotEditCommand =
  | { kind: "set_role"; id: string; role: string }
  | { kind: "remove_slot"; id: string }
  | { kind: "remove_text"; sourceNodeID: string }
  | { kind: "reorder"; fromID: string; toID: string };

interface PlannedReferenceSlotEdit {
  request: PlanNodeDraftEditRequest;
  nextEntries: ReferenceSlotKeyEntry[];
}

interface ReferenceSlotPlanContext {
  isTextReference: (slot: ReferenceSlot) => boolean;
  sourceTypes: Record<string, string>;
}

export interface DraftReferenceSlotTracker {
  resolve: (references: ReferenceSlot[]) => KeyedReferenceSlot[];
  canApply: (
    base: NodeDraft,
    command: ReferenceSlotEditCommand,
    isTextReference: (slot: ReferenceSlot) => boolean,
  ) => boolean;
  planEdit: (
    base: NodeDraft,
    command: ReferenceSlotEditCommand,
    context: ReferenceSlotPlanContext,
  ) => PlannedReferenceSlotEdit | undefined;
  sync: (applied: NodeDraft, entries: ReferenceSlotKeyEntry[], live?: NodeDraft) => void;
}

export function createDraftReferenceSlotTracker(): DraftReferenceSlotTracker {
  let next = 0;
  let entries: ReferenceSlotKeyEntry[] = [];
  // 仅由 planEdit 写入当前规划键表，并在 sync 提交后清空，不随推演在途的普通 resolve() 被清除
  let reserved: ReferenceSlotKeyEntry[] = [];
  const bySlot = new WeakMap<ReferenceSlot, string>();

  const computeKeys = (
    references: ReferenceSlot[],
    commit: boolean,
    recordAsReserved = false,
  ): KeyedReferenceSlot[] => {
    const claimed = new Set<string>();
    const directIDs = references.map((slot) => {
      const existing = bySlot.get(slot);
      if (existing) claimed.add(existing);
      return existing;
    });
    const queued = new Set<string>(claimed);
    const preferReserved = reserved.length > 0 && entriesMatchReferences(references, reserved);
    const primaryPending = collectUnclaimedKeys(preferReserved ? reserved : entries, queued);
    const fallbackPending = collectUnclaimedKeys(preferReserved ? entries : reserved, queued);
    const resolved = references.map((slot, index) => {
      const identity = referenceSlotIdentity(slot);
      const matched =
        directIDs[index] ??
        primaryPending.get(identity)?.shift() ??
        fallbackPending.get(identity)?.shift();
      const id = matched ?? (commit ? `reference-slot-${++next}` : "");
      if (commit) {
        bySlot.set(slot, id);
      }
      return { id, identity, slot, index };
    });
    if (commit) {
      const committed = stripSlotEntries(resolved);
      entries = committed;
      if (recordAsReserved) {
        reserved = committed;
      }
    }
    return resolved;
  };

  const buildEdit = (
    base: NodeDraft,
    baseEntries: ReadonlyArray<KeyedReferenceSlot>,
    command: ReferenceSlotEditCommand,
    context: ReferenceSlotPlanContext,
  ): PlannedReferenceSlotEdit | undefined => {
    switch (command.kind) {
      case "set_role": {
        if (!command.id) return undefined;
        const baseIndex = baseEntries.findIndex((entry) => entry.id === command.id);
        if (baseIndex < 0) return undefined;
        return {
          nextEntries: stripSlotEntries(baseEntries),
          request: {
            operation: "set_reference_role",
            draft: base,
            source_types: context.sourceTypes,
            slot_index: baseIndex,
            role: command.role,
          },
        };
      }
      case "remove_slot":
        if (!command.id) return undefined;
        return buildRemoveSlotEdit(
          base,
          baseEntries,
          baseEntries.findIndex((entry) => entry.id === command.id),
          context.sourceTypes,
        );
      case "remove_text":
        return buildRemoveSlotEdit(
          base,
          baseEntries,
          baseEntries.findIndex(({ slot }) => isMatchingTextReference(slot, command.sourceNodeID)),
          context.sourceTypes,
        );
      case "reorder": {
        if (!command.fromID || !command.toID) return undefined;
        const baseMediaEntries = baseEntries.filter(({ slot }) => !context.isTextReference(slot));
        const baseFrom = baseMediaEntries.findIndex(({ id }) => id === command.fromID);
        const baseTo = baseMediaEntries.findIndex(({ id }) => id === command.toID);
        if (baseFrom < 0 || baseTo < 0) return undefined;
        const positions = baseMediaEntries.map(({ index }) => index);
        const order = arrayMove(positions, baseFrom, baseTo);
        const reorderedEntries = [...baseEntries];
        positions.forEach((position, index) => {
          reorderedEntries[position] = baseEntries[order[index]!]!;
        });
        return {
          nextEntries: stripSlotEntries(reorderedEntries),
          request: {
            operation: "reorder_references",
            draft: base,
            source_types: context.sourceTypes,
            from_slot_index: baseMediaEntries[baseFrom]!.index,
            to_slot_index: baseMediaEntries[baseTo]!.index,
          },
        };
      }
    }
  };

  const canApply = (
    base: NodeDraft,
    command: ReferenceSlotEditCommand,
    isTextReference: (slot: ReferenceSlot) => boolean,
  ): boolean =>
    buildEdit(base, computeKeys(base.references, false), command, {
      isTextReference,
      sourceTypes: {},
    }) !== undefined;

  return {
    resolve: (references) => computeKeys(references, true),
    canApply,
    planEdit: (base, command, context) => {
      if (!canApply(base, command, context.isTextReference)) {
        return undefined;
      }
      return buildEdit(base, computeKeys(base.references, true, true), command, context);
    },
    sync: (applied, nextEntries, live) => {
      if (!entriesMatchReferences(applied.references, nextEntries)) return;
      entries = nextEntries.map((entry) => ({ ...entry }));
      reserved = [];
      const bind = (references: ReferenceSlot[]): void => {
        if (!entriesMatchReferences(references, nextEntries)) return;
        references.forEach((reference, index) => {
          bySlot.set(reference, nextEntries[index]!.id);
        });
      };
      bind(applied.references);
      if (live) bind(live.references);
    },
  };
}

function collectUnclaimedKeys(
  source: ReadonlyArray<ReferenceSlotKeyEntry>,
  excludedIDs: Set<string>,
): Map<string, string[]> {
  const byIdentity = new Map<string, string[]>();
  for (const entry of source) {
    if (excludedIDs.has(entry.id)) continue;
    excludedIDs.add(entry.id);
    const ids = byIdentity.get(entry.identity) ?? [];
    ids.push(entry.id);
    byIdentity.set(entry.identity, ids);
  }
  return byIdentity;
}

function isMatchingTextReference(slot: ReferenceSlot, sourceNodeID: string): boolean {
  return slot.kind === "node_reference" && slot.source_node_id === sourceNodeID;
}

function buildRemoveSlotEdit(
  base: NodeDraft,
  baseEntries: ReadonlyArray<KeyedReferenceSlot>,
  baseIndex: number,
  sourceTypes: Record<string, string>,
): PlannedReferenceSlotEdit | undefined {
  if (baseIndex < 0) return undefined;
  return {
    nextEntries: stripSlotEntries(baseEntries.filter((_entry, index) => index !== baseIndex)),
    request: {
      operation: "remove_reference",
      draft: base,
      source_types: sourceTypes,
      slot_index: baseIndex,
    },
  };
}

function entriesMatchReferences(
  references: ReadonlyArray<ReferenceSlot>,
  entries: ReadonlyArray<ReferenceSlotKeyEntry>,
): boolean {
  return (
    references.length === entries.length &&
    references.every(
      (reference, index) => referenceSlotIdentity(reference) === entries[index]!.identity,
    )
  );
}

function stripSlotEntries(entries: ReadonlyArray<ReferenceSlotKeyEntry>): ReferenceSlotKeyEntry[] {
  return entries.map(({ id, identity }) => ({ id, identity }));
}

export function partitionKeyedSlots(
  keyed: KeyedReferenceSlot[],
  isTextReference: (slot: ReferenceSlot) => boolean,
  slotKind: (slot: ReferenceSlot) => string,
): {
  keyedDraftReferences: KeyedReferenceSlot[];
  textSlots: KeyedReferenceSlot[];
  mediaSlots: KeyedReferenceSlot[];
  imageSlots: KeyedReferenceSlot[];
} {
  const textSlots: KeyedReferenceSlot[] = [];
  const mediaSlots: KeyedReferenceSlot[] = [];
  const imageSlots: KeyedReferenceSlot[] = [];
  for (const entry of keyed) {
    if (isTextReference(entry.slot)) {
      textSlots.push(entry);
    } else {
      mediaSlots.push(entry);
      if (slotKind(entry.slot) === "image") imageSlots.push(entry);
    }
  }
  return { keyedDraftReferences: keyed, textSlots, mediaSlots, imageSlots };
}

function referenceSlotIdentity(slot: ReferenceSlot): string {
  if (slot.kind === "node_reference") {
    return JSON.stringify([slot.kind, slot.source_node_id]);
  }
  return JSON.stringify([slot.kind, slot.asset_id]);
}

// ---- Go pending 上传与本地路径导入参考素材 ----

export interface ReferenceUploadContext {
  projectID: string;
  nodeID: string;
  draft: NodeDraft;
  sourceTypes: Record<string, string>;
  reservedKinds?: Record<string, number>;
  getReservedKinds?: () => Record<string, number>;
  isStillWritable: () => boolean;
}

async function assertReferenceAdmission(
  context: ReferenceUploadContext,
  kind: string,
): Promise<void> {
  const reservedKinds = context.getReservedKinds?.() ?? context.reservedKinds ?? {};
  const localRejection = referenceKindRejection(
    context.draft.reference_admission,
    kind,
    reservedKinds,
  );
  if (localRejection) {
    throw createReferenceAdmissionRejectionError(localRejection);
  }
  const assessment = await api.nodes.assessDraftReferenceAdmission(context.nodeID, {
    draft: context.draft,
    source_types: context.sourceTypes,
    kind,
    ...(Object.keys(reservedKinds).length > 0 ? { reserved_pending_kinds: reservedKinds } : {}),
  });
  if (!assessment.allowed) {
    throw createReferenceAdmissionRejectionError(
      assessment.reason || "当前输入模式不接受该媒体类型",
    );
  }
}

async function attachUploadedReference(
  context: ReferenceUploadContext,
  uploaded: Asset,
): Promise<NodeDraft | undefined> {
  let deleted = false;
  const cleanup = async () => {
    if (deleted) return;
    deleted = true;
    await api.assets.deleteAsset(uploaded.id).catch(() => {});
  };
  try {
    return await enqueueEntityWrite(context.nodeID, async () => {
      if (!context.isStillWritable()) {
        await cleanup();
        return undefined;
      }
      const latest = await api.nodes.getNodeDraft(context.nodeID);
      if (!context.isStillWritable()) {
        await cleanup();
        return undefined;
      }
      const planned = await api.nodes.planNodeDraftEdit(context.nodeID, {
        operation: "add_independent_asset",
        draft: latest,
        source_types: context.sourceTypes,
        asset_id: uploaded.id,
        kind: uploaded.kind,
      });
      if (!context.isStillWritable()) {
        await cleanup();
        return undefined;
      }
      return api.nodes.updateNodeConfig(context.nodeID, {
        expected_revision: latest.revision,
        references: planned.references,
      });
    });
  } catch (cause) {
    await cleanup();
    throw cause;
  }
}

export async function uploadReferenceBrowserFile(
  context: ReferenceUploadContext,
  file: File,
): Promise<NodeDraft | undefined> {
  if (!context.isStillWritable()) return undefined;
  const kind = mediaKindFromFile(file);
  if (!kind) {
    throw new Error("无法识别媒体类型");
  }
  await assertReferenceAdmission(context, kind);
  if (!context.isStillWritable()) return undefined;

  const pending = await api.assets.beginPendingUpload(context.projectID, kind, file.name);
  if (!context.isStillWritable()) {
    await api.assets.failPendingUpload(pending.id).catch(() => {});
    return undefined;
  }
  let ready: Asset;
  try {
    ready = await uploadPendingMedia(pending.id, file);
  } catch (cause) {
    // 若连接在后端提交 ready 后、客户端读完 JSON 前断开，优先查询终态继续绑定，避免误判失败并残留孤立素材
    const recovered = await api.assets.getAsset(pending.id).catch(() => null);
    const isRecoveredReady =
      recovered !== null &&
      (recovered.status === "ready" ||
        (recovered.status === undefined && Boolean(recovered.blob_id)));
    if (isRecoveredReady) {
      ready = recovered;
    } else {
      await api.assets.failPendingUpload(pending.id).catch(() => {});
      throw cause;
    }
  }

  if (!context.isStillWritable()) {
    await api.assets.deleteAsset(ready.id).catch(() => {});
    return undefined;
  }

  return attachUploadedReference(context, ready);
}

export async function importReferenceLocalPath(
  context: ReferenceUploadContext,
  path: string,
): Promise<NodeDraft | undefined> {
  if (!context.isStillWritable()) return undefined;
  const guessedKind = mediaKindFromPath(path);
  if (guessedKind) {
    await assertReferenceAdmission(context, guessedKind);
    if (!context.isStillWritable()) return undefined;
  } else if (context.draft.reference_admission?.ready !== true) {
    throw createReferenceAdmissionRejectionError("节点草稿尚未加载");
  }
  const imported = await api.assets.importMediaFile(context.projectID, path);
  if (!context.isStillWritable()) {
    await api.assets.deleteAsset(imported.id).catch(() => {});
    return undefined;
  }
  if (!guessedKind || imported.kind !== guessedKind) {
    try {
      await assertReferenceAdmission(context, imported.kind);
    } catch (cause) {
      await api.assets.deleteAsset(imported.id).catch(() => {});
      throw cause;
    }
    if (!context.isStillWritable()) {
      await api.assets.deleteAsset(imported.id).catch(() => {});
      return undefined;
    }
  }
  return attachUploadedReference(context, imported);
}

export interface UseNodeReferenceActionsOptions {
  nodeID: string;
  projectID: string;
  sessionID: RefObject<number>;
  isCurrentSession: (session: number) => boolean;
  readOnlyRef: RefObject<boolean>;
  taskLockedRef: RefObject<boolean>;
  submittingValidationRef: RefObject<boolean>;
  serverDraftRef: RefObject<NodeDraft | undefined>;
  slotTracker: DraftReferenceSlotTracker;
  isTextReference: (slot: ReferenceSlot) => boolean;
  sourceTypes: Record<string, string>;
  applyServerDraft: (nextDraft: NodeDraft, allowPromptReset: boolean) => boolean;
  clearValidationIssues: () => void;
  setPendingMutations: Dispatch<SetStateAction<number>>;
  setError: Dispatch<SetStateAction<string>>;
  setNotice: Dispatch<SetStateAction<string>>;
  runConfigMutation: (
    mutation: (currentNodeID: string) => Promise<NodeDraft>,
    expectedSession: number,
    retryFn?: () => void,
  ) => Promise<NodeDraft | undefined>;
  reportMutationError: (cause: unknown, expectedSession: number, retryFn?: () => void) => void;
  clearMutationErrorState: () => void;
}

export interface NodeReferenceActionsResult {
  pendingUploads: number;
  reservedUploadKinds: Record<string, number>;
  changeReferenceRole: (id: string, role: string) => void;
  removeReferenceSlot: (id: string) => void;
  removeTextReference: (sourceNodeID: string) => void;
  reorder: (fromID: string, toID: string) => void;
  addAsset: (asset: { id: string; kind: string }) => Promise<void>;
  addLibraryItem: (item: AssetItem) => Promise<void>;
  addBrowserFile: (file: File) => Promise<void>;
  addLocalPath: (path: string) => Promise<void>;
  addLocalPathRef: RefObject<(path: string) => Promise<void>>;
  waitForPendingUploads: () => Promise<boolean>;
  resetUploadTracking: (clearQueue?: boolean) => void;
}

export function useNodeReferenceActions({
  nodeID,
  projectID,
  sessionID,
  isCurrentSession,
  readOnlyRef,
  taskLockedRef,
  submittingValidationRef,
  serverDraftRef,
  slotTracker,
  isTextReference,
  sourceTypes,
  applyServerDraft,
  clearValidationIssues,
  setPendingMutations,
  setError,
  setNotice,
  runConfigMutation,
  reportMutationError,
  clearMutationErrorState,
}: UseNodeReferenceActionsOptions): NodeReferenceActionsResult {
  const [pendingUploads, setPendingUploads] = useState(0);
  const [reservedUploadKinds, setReservedUploadKinds] = useState<Record<string, number>>({});
  const reservedUploadKindsRef = useRef<Record<string, number>>({});
  const pendingUploadPromisesRef = useRef(new Set<Promise<boolean>>());

  const resetUploadTracking = useCallback((clearQueue = false) => {
    reservedUploadKindsRef.current = {};
    setReservedUploadKinds({});
    setPendingUploads(0);
    if (clearQueue) {
      pendingUploadPromisesRef.current.clear();
    }
  }, []);

  const waitForPendingUploads = useCallback(async (): Promise<boolean> => {
    let allSucceeded = true;
    while (pendingUploadPromisesRef.current.size > 0) {
      const batch = Array.from(pendingUploadPromisesRef.current);
      const outcomes = await Promise.all(batch);
      if (outcomes.some((ok) => !ok)) {
        allSucceeded = false;
      }
    }
    return allSucceeded;
  }, []);

  const dispatchSlotEdit = useCallback(
    async (command: ReferenceSlotEditCommand) => {
      const session = sessionID.current;
      const currentDraft = serverDraftRef.current;
      if (!isCurrentSession(session) || readOnlyRef.current || !currentDraft) return;
      if (!slotTracker.canApply(currentDraft, command, isTextReference)) return;
      setError("");
      clearMutationErrorState();
      clearValidationIssues();
      setPendingMutations((count) => count + 1);
      try {
        let plannedEntries: ReturnType<DraftReferenceSlotTracker["planEdit"]> | undefined;
        const saved = await enqueueEntityWrite(nodeID, async () => {
          const latest = await api.nodes.getNodeDraft(nodeID);
          const prepared = slotTracker.planEdit(latest, command, { isTextReference, sourceTypes });
          if (!prepared) return undefined;
          plannedEntries = prepared;
          const plannedDraft = await api.nodes.planNodeDraftEdit(nodeID, prepared.request);
          return api.nodes.updateNodeConfig(nodeID, {
            expected_revision: latest.revision,
            references: plannedDraft.references,
          });
        });
        if (!saved || !isCurrentSession(session)) return;
        applyServerDraft(saved, false);
        clearMutationErrorState();
        if (plannedEntries) {
          slotTracker.sync(saved, plannedEntries.nextEntries, saved);
        }
      } catch (cause) {
        reportMutationError(cause, session, () => void dispatchSlotEdit(command));
      } finally {
        if (isCurrentSession(session)) {
          setPendingMutations((count) => Math.max(0, count - 1));
        }
      }
    },
    [
      applyServerDraft,
      clearMutationErrorState,
      clearValidationIssues,
      isCurrentSession,
      isTextReference,
      nodeID,
      readOnlyRef,
      reportMutationError,
      serverDraftRef,
      sessionID,
      setError,
      setPendingMutations,
      slotTracker,
      sourceTypes,
    ],
  );

  const dispatchSlotEditRef = useRef(dispatchSlotEdit);
  dispatchSlotEditRef.current = dispatchSlotEdit;

  const changeReferenceRole = useCallback((id: string, role: string) => {
    void dispatchSlotEditRef.current({ kind: "set_role", id, role });
  }, []);
  const removeReferenceSlot = useCallback((id: string) => {
    void dispatchSlotEditRef.current({ kind: "remove_slot", id });
  }, []);
  const removeTextReference = useCallback((sourceNodeID: string) => {
    void dispatchSlotEditRef.current({ kind: "remove_text", sourceNodeID });
  }, []);
  const reorder = useCallback((fromID: string, toID: string) => {
    if (fromID === toID) return;
    void dispatchSlotEditRef.current({ kind: "reorder", fromID, toID });
  }, []);

  const addAsset = useCallback(
    async (asset: { id: string; kind: string }) => {
      if (readOnlyRef.current) return;
      const session = sessionID.current;
      const currentDraft = serverDraftRef.current;
      const rejection = referenceKindRejection(
        currentDraft?.reference_admission,
        asset.kind,
        reservedUploadKindsRef.current,
      );
      if (rejection) throw new Error(rejection);
      const saved = await runConfigMutation(async (targetNodeID) => {
        const latest = await api.nodes.getNodeDraft(targetNodeID);
        const planned = await api.nodes.planNodeDraftEdit(targetNodeID, {
          operation: "add_independent_asset",
          draft: latest,
          source_types: sourceTypes,
          asset_id: asset.id,
          kind: asset.kind,
        });
        return api.nodes.updateNodeConfig(targetNodeID, {
          expected_revision: latest.revision,
          references: planned.references,
        });
      }, session);
      if (!saved && isCurrentSession(session)) {
        throw new Error("节点草稿已更新，请重试");
      }
    },
    [isCurrentSession, readOnlyRef, runConfigMutation, serverDraftRef, sessionID, sourceTypes],
  );

  const addLibraryItem = useCallback(
    async (item: AssetItem) => {
      if (readOnlyRef.current) return;
      const session = sessionID.current;
      if (!isMediaKind(item.kind) || !item.blob_id) {
        throw new Error("该资源库条目不能作为参考素材");
      }
      const rejection = referenceKindRejection(
        serverDraftRef.current?.reference_admission,
        item.kind,
        reservedUploadKindsRef.current,
      );
      if (rejection) throw new Error(rejection);
      const reservedPending = { ...reservedUploadKindsRef.current };
      await runConfigMutation(async (targetNodeID) => {
        const latest = await api.nodes.getNodeDraft(targetNodeID);
        const assessment = await api.nodes.assessDraftReferenceAdmission(targetNodeID, {
          draft: latest,
          source_types: sourceTypes,
          kind: item.kind,
          ...(Object.keys(reservedPending).length > 0
            ? { reserved_pending_kinds: reservedPending }
            : {}),
        });
        if (!assessment.allowed || !assessment.role) {
          throw new Error(assessment.reason || "没有可用的参考角色");
        }
        return api.nodes.addDraftLibraryReference(
          targetNodeID,
          latest.revision,
          item.id,
          assessment.role,
        );
      }, session);
    },
    [readOnlyRef, runConfigMutation, serverDraftRef, sessionID, sourceTypes],
  );

  const runTrackedUpload = useCallback(
    (
      session: number,
      reservedKind: string | undefined,
      task: () => Promise<boolean>,
    ): Promise<boolean> => {
      if (reservedKind) {
        reservedUploadKindsRef.current = adjustReservedKinds(
          reservedUploadKindsRef.current,
          reservedKind,
          1,
        );
        setReservedUploadKinds(reservedUploadKindsRef.current);
      }
      setPendingUploads((count) => count + 1);
      const runPromise = task().finally(() => {
        pendingUploadPromisesRef.current.delete(tracked);
        if (sessionID.current === session) {
          if (reservedKind) {
            reservedUploadKindsRef.current = adjustReservedKinds(
              reservedUploadKindsRef.current,
              reservedKind,
              -1,
            );
            setReservedUploadKinds(reservedUploadKindsRef.current);
          }
          setPendingUploads((count) => Math.max(0, count - 1));
        }
      });
      const tracked = runPromise.then(
        (ok) => ok,
        () => false,
      );
      pendingUploadPromisesRef.current.add(tracked);
      return runPromise;
    },
    [sessionID],
  );

  const addBrowserFile = useCallback(
    async (file: File) => {
      if (readOnlyRef.current) return;
      const session = sessionID.current;
      const currentDraft = serverDraftRef.current;
      if (!currentDraft) return;
      const reservedKind = mediaKindFromFile(file);
      await runTrackedUpload(session, reservedKind, async () => {
        try {
          const saved = await uploadReferenceBrowserFile(
            {
              projectID,
              nodeID,
              draft: currentDraft,
              sourceTypes,
              getReservedKinds: () =>
                reservedKind
                  ? adjustReservedKinds(reservedUploadKindsRef.current, reservedKind, -1)
                  : reservedUploadKindsRef.current,
              isStillWritable: () =>
                isCurrentSession(session) &&
                !taskLockedRef.current &&
                !submittingValidationRef.current,
            },
            file,
          );
          if (!saved || !isCurrentSession(session)) return false;
          applyServerDraft(saved, false);
          setError("");
          clearMutationErrorState();
          return true;
        } catch (cause) {
          if (!isCurrentSession(session)) return false;
          if (isReferenceAdmissionRejectionError(cause)) {
            setNotice(cause instanceof Error ? cause.message : "当前输入模式不接受该媒体类型");
            return true;
          }
          reportMutationError(cause, session);
          return false;
        }
      });
    },
    [
      applyServerDraft,
      clearMutationErrorState,
      isCurrentSession,
      nodeID,
      projectID,
      readOnlyRef,
      reportMutationError,
      runTrackedUpload,
      serverDraftRef,
      sessionID,
      setError,
      setNotice,
      sourceTypes,
      submittingValidationRef,
      taskLockedRef,
    ],
  );

  const addLocalPath = useCallback(
    async (path: string) => {
      if (readOnlyRef.current) return;
      const session = sessionID.current;
      const currentDraft = serverDraftRef.current;
      if (!currentDraft) return;
      const reservedKind = mediaKindFromPath(path);
      await runTrackedUpload(session, reservedKind, async () => {
        try {
          const saved = await importReferenceLocalPath(
            {
              projectID,
              nodeID,
              draft: currentDraft,
              sourceTypes,
              getReservedKinds: () =>
                reservedKind
                  ? adjustReservedKinds(reservedUploadKindsRef.current, reservedKind, -1)
                  : reservedUploadKindsRef.current,
              isStillWritable: () =>
                isCurrentSession(session) &&
                !taskLockedRef.current &&
                !submittingValidationRef.current,
            },
            path,
          );
          if (!saved || !isCurrentSession(session)) return false;
          applyServerDraft(saved, false);
          setError("");
          clearMutationErrorState();
          return true;
        } catch (cause) {
          if (!isCurrentSession(session)) return false;
          if (isReferenceAdmissionRejectionError(cause)) {
            setNotice(cause instanceof Error ? cause.message : "当前输入模式不接受该媒体类型");
            return true;
          }
          reportMutationError(cause, session);
          throw cause;
        }
      });
    },
    [
      applyServerDraft,
      clearMutationErrorState,
      isCurrentSession,
      nodeID,
      projectID,
      readOnlyRef,
      reportMutationError,
      runTrackedUpload,
      serverDraftRef,
      sessionID,
      setError,
      setNotice,
      sourceTypes,
      submittingValidationRef,
      taskLockedRef,
    ],
  );

  const addLocalPathRef = useRef(addLocalPath);
  addLocalPathRef.current = addLocalPath;

  return {
    pendingUploads,
    reservedUploadKinds,
    changeReferenceRole,
    removeReferenceSlot,
    removeTextReference,
    reorder,
    addAsset,
    addLibraryItem,
    addBrowserFile,
    addLocalPath,
    addLocalPathRef,
    waitForPendingUploads,
    resetUploadTracking,
  };
}

// ---- Reference Slot Components ----

export function LinkedReferenceBadge({
  kind,
  overlay = false,
}: {
  kind: ReferenceSlot["kind"];
  overlay?: boolean;
}): ReactElement | null {
  if (kind !== "node_reference") return null;
  return (
    <span
      className={cn(
        "configuration-linked-reference inline-grid flex-none place-items-center pointer-events-none",
        overlay
          ? "absolute right-1 bottom-1 size-3.5 rounded-full bg-media-overlay text-ink-primary/85"
          : "text-ink-secondary",
      )}
      role="img"
      aria-label="画布连线引用"
    >
      <Link size={10} aria-hidden="true" />
    </span>
  );
}

export interface SortableReferenceSlotProps {
  id: string;
  number: number;
  slot: ReferenceSlot;
  kind: string;
  suspended: boolean;
  readOnly: boolean;
  imageOrdinal: number;
  roles: string[];
  roleKinds: Record<string, string[]>;
  orderedImageMode: boolean;
  onRoleChange: (role: string) => void;
  onRemove: () => void;
}

export function SortableReferenceSlot({
  id,
  number,
  slot,
  kind,
  suspended,
  readOnly,
  imageOrdinal,
  roles,
  roleKinds,
  orderedImageMode,
  onRoleChange,
  onRemove,
}: SortableReferenceSlotProps): ReactElement {
  const sortable = useSortable({ id, disabled: readOnly });
  const compatibleRoles = roles.filter(
    (role) => role === slot.role || roleKinds[role]?.includes(kind),
  );
  const chooseRole = !orderedImageMode && compatibleRoles.length > 1;
  const dedicatedImageRole =
    orderedImageMode &&
    kind === "image" &&
    (slot.role === "first_frame" || slot.role === "last_frame");
  const label =
    kind === "image" && !dedicatedImageRole ? `图${imageOrdinal}` : roleLabel(slot.role);
  return (
    <article
      ref={sortable.setNodeRef}
      className={cn(
        "reference-slot group relative w-[54px] flex-none touch-none outline-none",
        readOnly ? "is-readonly cursor-default" : "cursor-grab active:cursor-grabbing",
        sortable.isDragging && "is-dragging opacity-25",
      )}
      data-testid={`reference-slot-${number}`}
      data-slot-asset={slot.asset_id}
      aria-label={`参考素材 ${number}`}
      {...sortable.attributes}
      {...sortable.listeners}
      tabIndex={readOnly ? -1 : 0}
      aria-disabled={readOnly || undefined}
      style={{
        transform: CSS.Transform.toString(sortable.transform),
        transition: sortable.transition,
      }}
    >
      <MediaFrame
        radius="md"
        rim={false}
        className="reference-slot-visual size-[54px] flex-none border border-border-subtle bg-interactive-subtle shadow-card-sm [&_img]:size-full [&_img]:object-cover [&_video]:size-full [&_video]:object-cover"
        data-testid={`reference-slot-${number}-visual`}
      >
        <MediaAssetVisual
          kind={kind}
          media={slot.media}
          name={slot.media?.name}
          mode={kind === "image" ? "thumbnail" : "icon"}
        />
        <LinkedReferenceBadge kind={slot.kind} overlay />
      </MediaFrame>
      <div
        className="mt-0.5 flex min-h-[15px] items-center justify-center text-[11px] leading-[15px] whitespace-nowrap tabular-nums text-ink-secondary"
        data-testid={`reference-slot-${number}-caption`}
      >
        {chooseRole ? (
          <ConfigurationSelect
            suspended={suspended}
            items={compatibleRoles.map((role) => ({
              value: role,
              label: roleLabel(role),
            }))}
            value={slot.role}
            disabled={readOnly}
            onValueChange={(value) => {
              if (typeof value === "string") onRoleChange(value);
            }}
          >
            <SelectTrigger
              className="reference-slot-role min-h-[15px]! min-w-0! overflow-hidden border-0! bg-transparent! p-0! text-[11px]! leading-[15px]! text-inherit! hover:text-ink-primary! disabled:cursor-not-allowed disabled:opacity-55 [&_.ui-select-icon]:hidden!"
              data-testid={`reference-slot-${number}-role`}
              aria-label={`参考素材 ${number} 用途`}
              onPointerDown={(event) => event.stopPropagation()}
            >
              <SelectValue>{(value) => roleLabel(String(value ?? ""))}</SelectValue>
            </SelectTrigger>
            <SelectContent finalFocus={!suspended}>
              {compatibleRoles.map((role) => (
                <SelectItem key={role} value={role}>
                  {roleLabel(role)}
                </SelectItem>
              ))}
            </SelectContent>
          </ConfigurationSelect>
        ) : (
          <span className="reference-slot-role-label">{label}</span>
        )}
      </div>
      <button
        className={cn(
          "reference-slot-remove pointer-events-none absolute -top-[5px] -right-[5px] grid size-4 cursor-pointer place-items-center rounded-full border-0 bg-media-overlay p-0 text-ink-primary opacity-0 transition-opacity duration-160 ease-optical group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100",
          readOnly && "hidden",
        )}
        data-media-focus="inset"
        data-testid={`reference-slot-remove-${number}`}
        type="button"
        aria-label={`移除参考素材 ${number}`}
        title="移除参考素材"
        disabled={readOnly}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={onRemove}
      >
        <XIcon size={10} />
      </button>
    </article>
  );
}

export interface ConfigurationReferencesProps {
  dropHover: boolean;
  readOnly: boolean;
  setDropHover: Dispatch<SetStateAction<boolean>>;
  addBrowserFile: (file: File) => Promise<void>;
  addLocalPath: (path: string) => Promise<void>;
  active: RefObject<boolean>;
  nodeDeleted: RefObject<boolean>;
  setError: Dispatch<SetStateAction<string>>;
  setPickerOpen: Dispatch<SetStateAction<boolean>>;
  mediaSlots: KeyedReferenceSlot[];
  sensors: SensorDescriptor<SensorOptions>[];
  dragStart: (event: DragStartEvent) => void;
  dragEnd: (event: DragEndEvent) => void;
  setActiveSlot: Dispatch<SetStateAction<string | null>>;
  slotKind: (slot: ReferenceSlot) => string;
  suspended: boolean;
  imageSlots: KeyedReferenceSlot[];
  roles: string[];
  roleKinds: Record<string, string[]>;
  orderedImageMode: boolean;
  changeReferenceRole: (id: string, role: string) => void;
  removeReferenceSlot: (id: string) => void;
  activeSlotValue: ReferenceSlot | undefined;
}

export const ConfigurationReferences = memo(function ConfigurationReferences({
  dropHover,
  readOnly,
  setDropHover,
  addBrowserFile,
  addLocalPath,
  active,
  nodeDeleted,
  setError,
  setPickerOpen,
  mediaSlots,
  sensors,
  dragStart,
  dragEnd,
  setActiveSlot,
  slotKind,
  suspended,
  imageSlots,
  roles,
  roleKinds,
  orderedImageMode,
  changeReferenceRole,
  removeReferenceSlot,
  activeSlotValue,
}: ConfigurationReferencesProps): React.JSX.Element {
  return (
    <div
      className={cn(
        "configuration-slots flex min-h-[54px] shrink-0 items-start gap-[9px] overflow-x-auto rounded-lg p-1.5 transition-shadow duration-160 ease-optical",
        dropHover && "is-drop-hover ring-1 ring-inset ring-focus-ring",
      )}
      data-testid="configuration-slots"
      onDragOver={(event) => {
        if (hasDraggedFiles(event.dataTransfer)) {
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = readOnly ? "none" : "copy";
          if (!readOnly) setDropHover(true);
          return;
        }
        if (!readOnly) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as globalThis.Node | null)) {
          return;
        }
        setDropHover(false);
      }}
      onDrop={(event: ReactDragEvent<HTMLDivElement>) => {
        if (readOnly) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        const dropped = droppedMediaFromDataTransfer(event.dataTransfer);
        if (!dropped) {
          if (hasDraggedFiles(event.dataTransfer)) {
            event.preventDefault();
            event.stopPropagation();
            setDropHover(false);
          }
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        setDropHover(false);
        if (!claimDomFileDrop(event.nativeEvent, [dropped.name])) {
          return;
        }
        if (dropped.kind === "file") {
          void addBrowserFile(dropped.file);
          return;
        }
        void addLocalPath(dropped.path).catch((cause) => {
          if (active.current && !nodeDeleted.current) {
            setError(formatConfigurationError(cause));
          }
        });
      }}
    >
      <button
        className="reference-slot-add grid size-[54px] flex-none cursor-pointer place-items-center rounded-md border border-dashed border-interactive-strong bg-interactive-subtle text-ink-secondary shadow-card-sm hover:border-border-emphasis hover:bg-interactive-hover hover:text-ink-primary disabled:cursor-not-allowed disabled:border-border-subtle disabled:bg-interactive-subtle disabled:text-ink-muted disabled:opacity-45"
        data-testid="reference-slot-add"
        type="button"
        aria-label="添加参考素材"
        title="添加参考素材"
        disabled={readOnly}
        onClick={() => {
          setPickerOpen(true);
        }}
      >
        <Plus size={17} />
      </button>
      {mediaSlots.length ? (
        <Divider orientation="vertical" className="slot-divider mt-[11px] h-8 bg-border-subtle" />
      ) : null}
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragStart={dragStart}
        onDragEnd={dragEnd}
        onDragCancel={() => setActiveSlot(null)}
      >
        <SortableContext
          items={mediaSlots.map(({ id }) => id)}
          strategy={horizontalListSortingStrategy}
        >
          {mediaSlots.map(({ slot, id }, position) => (
            <SortableReferenceSlot
              key={id}
              id={id}
              number={position + 1}
              slot={slot}
              kind={slotKind(slot)}
              suspended={suspended}
              readOnly={readOnly}
              imageOrdinal={imageSlots.findIndex(({ id: candidateID }) => candidateID === id) + 1}
              roles={roles}
              roleKinds={roleKinds}
              orderedImageMode={orderedImageMode}
              onRoleChange={(role) => changeReferenceRole(id, role)}
              onRemove={() => removeReferenceSlot(id)}
            />
          ))}
        </SortableContext>
        {createPortal(
          <DragOverlay style={{ zIndex: 95 }} dropAnimation={null}>
            {activeSlotValue ? (
              <MediaFrame
                radius="md"
                rim={false}
                className="reference-slot-drag-overlay z-95 size-[54px] flex-none shadow-aperture-focused ring-1 ring-inset ring-focus-ring [&_img]:size-full [&_img]:object-cover [&_video]:size-full [&_video]:object-cover"
                data-testid="reference-slot-drag-overlay"
              >
                <MediaAssetVisual
                  kind={slotKind(activeSlotValue)}
                  media={activeSlotValue.media}
                  name={activeSlotValue.media?.name}
                  mode={slotKind(activeSlotValue) === "image" ? "thumbnail" : "icon"}
                />
              </MediaFrame>
            ) : null}
          </DragOverlay>,
          document.body,
        )}
      </DndContext>
    </div>
  );
});
