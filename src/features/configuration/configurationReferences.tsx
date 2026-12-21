import type { SensorDescriptor, SensorOptions } from "@dnd-kit/core";
import {
  closestCenter,
  DndContext,
  DragOverlay,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { horizontalListSortingStrategy, SortableContext, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type DragEvent as ReactDragEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import { createPortal } from "react-dom";
import { Divider } from "@/components/ui/divider";
import { AudioLines, Film, ImageIcon, Link, Plus, XIcon } from "@/components/ui/icons";
import { MediaFrame } from "@/components/ui/media-frame";
import { SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { usePrefersReducedMotion } from "@/lib/reducedMotion";
import { cn } from "@/lib/utils";
import {
  api,
  uploadPendingMedia,
  type Asset,
  type AssetItem,
  type Node,
  type NodeConfig,
  type ReferenceSlot,
  type RoleMetadata,
} from "@/api/client";
import { enqueueEntityWrite, flushEntityWriter } from "@/api/useEntityWriter";
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import { claimDomFileDrop } from "@/lib/fileDrop";
import {
  droppedMediaFromDataTransfer,
  hasDraggedFiles,
  isMediaKind,
  mediaKindFromFile,
  mediaKindFromPath,
} from "@/lib/mediaAssets";
import { roleLabel } from "@/lib/catalogLabels";
import { activeMessages, useLocale } from "@/lib/i18n";
import { renderReferenceAdmissionReason } from "@/lib/validationMessages";
import { ConfigurationSelect, formatConfigurationError } from "./ConfigurationControls";
import { adjustReservedKinds, referenceKindRejection } from "./configFormHelpers";
import {
  isFixedSemanticRole,
  measureTextWidth,
  resolveReferenceDisplayNames,
  truncateMiddleToWidth,
} from "./referenceDisplayName";
import type {
  KeyedReferenceSlot,
  PendingReferenceReorder,
  ReferenceSlotEditCommand,
} from "./referenceSlotOrdering";
import { planReferenceSlotEdit } from "./referenceSlotOrdering";
import {
  overlayTransition,
  SORTABLE_TRANSITION,
  useReferenceDragMotion,
} from "./referenceDragMotion";

const quotaKinds = ["image", "video", "audio"] as const;
type QuotaKind = (typeof quotaKinds)[number];

export const quotaIcons = {
  image: ImageIcon,
  video: Film,
  audio: AudioLines,
};

export const quotaLabels: Record<QuotaKind, string> = {
  get image() {
    return activeMessages().panelQuotaImage();
  },
  get video() {
    return activeMessages().panelQuotaVideo();
  },
  get audio() {
    return activeMessages().panelQuotaAudio();
  },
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

// ---- Go pending 上传与本地路径导入参考素材 ----

export interface ReferenceUploadContext {
  projectID: string;
  nodeID: string;
  config: NodeConfig;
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
    context.config.reference_admission,
    kind,
    reservedKinds,
  );
  if (localRejection) {
    throw createReferenceAdmissionRejectionError(localRejection);
  }
  const assessment = await api.nodes.assessConfigReferenceAdmission(context.nodeID, {
    config: context.config,
    source_types: context.sourceTypes,
    kind,
    ...(Object.keys(reservedKinds).length > 0 ? { reserved_pending_kinds: reservedKinds } : {}),
  });
  if (!assessment.allowed) {
    throw createReferenceAdmissionRejectionError(renderReferenceAdmissionReason(assessment));
  }
}

async function attachUploadedReference(
  context: ReferenceUploadContext,
  uploaded: Asset,
): Promise<NodeConfig | undefined> {
  let deleted = false;
  const cleanup = async () => {
    if (deleted) return;
    deleted = true;
    await api.assets.deleteAsset(uploaded.id).catch(() => {});
  };
  try {
    await flushEntityWriter(context.nodeID);
    return await enqueueEntityWrite(context.nodeID, async () => {
      if (!context.isStillWritable()) {
        await cleanup();
        return undefined;
      }
      const latest = await api.nodes.getNodeConfig(context.nodeID);
      if (!context.isStillWritable()) {
        await cleanup();
        return undefined;
      }
      const planned = await api.nodes.planNodeConfigEdit(context.nodeID, {
        operation: "add_independent_asset",
        config: latest,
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
): Promise<NodeConfig | undefined> {
  if (!context.isStillWritable()) return undefined;
  const kind = mediaKindFromFile(file);
  if (!kind) {
    throw new Error(activeMessages().panelUnrecognizedMediaType());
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
): Promise<NodeConfig | undefined> {
  if (!context.isStillWritable()) return undefined;
  const guessedKind = mediaKindFromPath(path);
  if (guessedKind) {
    await assertReferenceAdmission(context, guessedKind);
    if (!context.isStillWritable()) return undefined;
  } else if (context.config.reference_admission?.ready !== true) {
    throw createReferenceAdmissionRejectionError(
      renderReferenceAdmissionReason({ reason_code: "not_loaded" }),
    );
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
  configRef: RefObject<NodeConfig | undefined>;
  isTextReference: (slot: ReferenceSlot) => boolean;
  sourceTypes: Record<string, string>;
  applyConfig: (nextConfig: NodeConfig) => boolean;
  setPendingMutations: Dispatch<SetStateAction<number>>;
  setError: Dispatch<SetStateAction<string>>;
  setNotice: Dispatch<SetStateAction<string>>;
  runConfigMutation: (
    mutation: (currentNodeID: string) => Promise<NodeConfig>,
    expectedSession: number,
    retryFn?: () => void,
  ) => Promise<NodeConfig | undefined>;
  reportMutationError: (cause: unknown, expectedSession: number, retryFn?: () => void) => void;
  clearMutationErrorState: () => void;
}

export interface NodeReferenceActionsResult {
  pendingUploads: number;
  pendingReorders: PendingReferenceReorder[];
  reservedUploadKinds: Record<string, number>;
  changeReferenceRole: (id: string, role: string) => void;
  removeReferenceSlot: (id: string) => void;
  removeTextReference: (sourceNodeID: string) => void;
  reorder: (fromID: string, toID: string) => void;
  addAsset: (asset: { id: string; kind: string }) => Promise<void>;
  addCanvasNodeReference: (sourceNodeID: string) => Promise<void>;
  addLibraryItem: (item: AssetItem) => Promise<void>;
  addBrowserFile: (file: File) => Promise<void>;
  addLocalPath: (path: string) => Promise<void>;
  addLocalPathRef: RefObject<(path: string) => Promise<void>>;
  waitForPendingUploads: () => Promise<boolean>;
  resetUploadTracking: (clearQueue?: boolean) => void;
  resetPendingReorders: () => void;
  createReorderChainAborter: () => () => void;
}

function removePendingReorder(
  current: PendingReferenceReorder[],
  seq: number,
): PendingReferenceReorder[] {
  if (!current.some((item) => item.seq === seq)) return current;
  return current.filter((item) => item.seq !== seq);
}

export function useNodeReferenceActions({
  nodeID,
  projectID,
  sessionID,
  isCurrentSession,
  readOnlyRef,
  taskLockedRef,
  submittingValidationRef,
  configRef,
  isTextReference,
  sourceTypes,
  applyConfig,
  setPendingMutations,
  setError,
  setNotice,
  runConfigMutation,
  reportMutationError,
  clearMutationErrorState,
}: UseNodeReferenceActionsOptions): NodeReferenceActionsResult {
  const [pendingUploads, setPendingUploads] = useState(0);
  const [pendingReorders, setPendingReorders] = useState<PendingReferenceReorder[]>([]);
  const [reservedUploadKinds, setReservedUploadKinds] = useState<Record<string, number>>({});
  const reservedUploadKindsRef = useRef<Record<string, number>>({});
  const pendingUploadPromisesRef = useRef(new Set<Promise<boolean>>());
  const reorderSeqRef = useRef(0);
  const reorderChainRef = useRef({ aborted: false });

  const resetUploadTracking = useCallback((clearQueue = false) => {
    reservedUploadKindsRef.current = {};
    setReservedUploadKinds({});
    setPendingUploads(0);
    if (clearQueue) {
      pendingUploadPromisesRef.current.clear();
    }
  }, []);

  const resetPendingReorders = useCallback(() => {
    // 切节点仅清当前可见乐观顺序并开新链，不置位旧链 aborted，使旧节点已入队编辑仍可落盘
    reorderChainRef.current = { aborted: false };
    setPendingReorders((current) => (current.length ? [] : current));
  }, []);

  const createReorderChainAborter = useCallback((): (() => void) => {
    const chain = reorderChainRef.current;
    const ownerSession = sessionID.current;
    return () => {
      chain.aborted = true;
      if (reorderChainRef.current === chain) {
        reorderChainRef.current = { aborted: false };
      }
      if (isCurrentSession(ownerSession)) {
        setPendingReorders((current) => (current.length ? [] : current));
      }
    };
  }, [isCurrentSession, sessionID]);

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
      const currentConfig = configRef.current;
      if (!isCurrentSession(session) || readOnlyRef.current || !currentConfig) return;
      if (!planReferenceSlotEdit(currentConfig, command, { isTextReference, sourceTypes: {} })) {
        return;
      }
      const isReorder = command.kind === "reorder";
      const chain = reorderChainRef.current;
      const seq = isReorder ? ++reorderSeqRef.current : null;
      if (isReorder && seq !== null) {
        setPendingReorders((current) => [
          ...current,
          { seq, fromID: command.fromID, toID: command.toID },
        ]);
      }
      setError("");
      clearMutationErrorState();
      setPendingMutations((count) => count + 1);
      try {
        try {
          await flushEntityWriter(nodeID);
        } catch (cause) {
          // 前排同链重排失败已中止本条命令并报告错误，不覆盖其重试入口
          if (isReorder && chain.aborted) return;
          throw cause;
        }
        await enqueueEntityWrite(nodeID, async () => {
          if (isReorder && chain.aborted) {
            return undefined;
          }
          try {
            const latest = await api.nodes.getNodeConfig(nodeID);
            if (isReorder && chain.aborted) {
              return undefined;
            }
            const request = planReferenceSlotEdit(latest, command, {
              isTextReference,
              sourceTypes,
            });
            if (!request) return undefined;
            const plannedConfig = await api.nodes.planNodeConfigEdit(nodeID, request);
            if (isReorder && chain.aborted) {
              return undefined;
            }
            const saved = await api.nodes.updateNodeConfig(nodeID, {
              expected_revision: latest.revision,
              references: plannedConfig.references,
            });
            if (!isCurrentSession(session)) {
              return saved;
            }
            if (!configRef.current || saved.revision >= configRef.current.revision) {
              applyConfig(saved);
              clearMutationErrorState();
              if (seq !== null) {
                setPendingReorders((current) => removePendingReorder(current, seq));
              }
            }
            return saved;
          } catch (cause) {
            // 在 SerialQueue 释放队尾前同步中止当前重排链，阻止同链后续重排在旧顺序上继续写入并覆盖错误反馈
            if (isReorder && !chain.aborted) {
              chain.aborted = true;
              if (reorderChainRef.current === chain) {
                reorderChainRef.current = { aborted: false };
              }
              if (isCurrentSession(session)) {
                setPendingReorders((current) => (current.length ? [] : current));
              }
            }
            throw cause;
          }
        });
      } catch (cause) {
        reportMutationError(cause, session, () => void dispatchSlotEdit(command));
      } finally {
        if (isCurrentSession(session)) {
          if (seq !== null) {
            setPendingReorders((current) => removePendingReorder(current, seq));
          }
          setPendingMutations((count) => Math.max(0, count - 1));
        }
      }
    },
    [
      applyConfig,
      clearMutationErrorState,
      isCurrentSession,
      isTextReference,
      nodeID,
      readOnlyRef,
      reportMutationError,
      configRef,
      sessionID,
      setError,
      setPendingMutations,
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
      const currentConfig = configRef.current;
      const rejection = referenceKindRejection(
        currentConfig?.reference_admission,
        asset.kind,
        reservedUploadKindsRef.current,
      );
      if (rejection) throw new Error(rejection);
      const saved = await runConfigMutation(async (targetNodeID) => {
        const latest = await api.nodes.getNodeConfig(targetNodeID);
        const planned = await api.nodes.planNodeConfigEdit(targetNodeID, {
          operation: "add_independent_asset",
          config: latest,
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
        throw new Error(activeMessages().panelConfigUpdatedRetry());
      }
    },
    [isCurrentSession, readOnlyRef, runConfigMutation, configRef, sessionID, sourceTypes],
  );

  const addCanvasNodeReference = useCallback(
    async (sourceNodeID: string) => {
      if (readOnlyRef.current) return;
      const session = sessionID.current;
      const saved = await runConfigMutation(async (targetNodeID) => {
        await api.nodes.addPickerNodeReference(sourceNodeID, targetNodeID);
        return api.nodes.getNodeConfig(targetNodeID);
      }, session);
      if (!saved && isCurrentSession(session)) {
        throw new Error(activeMessages().panelConfigUpdatedRetry());
      }
    },
    [isCurrentSession, readOnlyRef, runConfigMutation, sessionID],
  );

  const addLibraryItem = useCallback(
    async (item: AssetItem) => {
      if (readOnlyRef.current) return;
      const session = sessionID.current;
      if (!isMediaKind(item.kind) || !item.blob_id) {
        throw new Error(activeMessages().panelLibraryItemNotReferenceable());
      }
      const rejection = referenceKindRejection(
        configRef.current?.reference_admission,
        item.kind,
        reservedUploadKindsRef.current,
      );
      if (rejection) throw new Error(rejection);
      const reservedPending = { ...reservedUploadKindsRef.current };
      await runConfigMutation(async (targetNodeID) => {
        const latest = await api.nodes.getNodeConfig(targetNodeID);
        const assessment = await api.nodes.assessConfigReferenceAdmission(targetNodeID, {
          config: latest,
          source_types: sourceTypes,
          kind: item.kind,
          ...(Object.keys(reservedPending).length > 0
            ? { reserved_pending_kinds: reservedPending }
            : {}),
        });
        if (!assessment.allowed || !assessment.role) {
          throw new Error(renderReferenceAdmissionReason(assessment));
        }
        return api.nodes.addConfigLibraryReference(
          targetNodeID,
          latest.revision,
          item.id,
          assessment.role,
        );
      }, session);
    },
    [readOnlyRef, runConfigMutation, configRef, sessionID, sourceTypes],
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
      const currentConfig = configRef.current;
      if (!currentConfig) return;
      const reservedKind = mediaKindFromFile(file);
      await runTrackedUpload(session, reservedKind, async () => {
        try {
          const saved = await uploadReferenceBrowserFile(
            {
              projectID,
              nodeID,
              config: currentConfig,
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
          applyConfig(saved);
          setError("");
          clearMutationErrorState();
          return true;
        } catch (cause) {
          if (!isCurrentSession(session)) return false;
          if (isReferenceAdmissionRejectionError(cause)) {
            setNotice(
              cause instanceof Error
                ? cause.message
                : renderReferenceAdmissionReason({ reason_code: "media_not_accepted" }),
            );
            return true;
          }
          reportMutationError(cause, session);
          return false;
        }
      });
    },
    [
      applyConfig,
      clearMutationErrorState,
      isCurrentSession,
      nodeID,
      projectID,
      readOnlyRef,
      reportMutationError,
      runTrackedUpload,
      configRef,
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
      const currentConfig = configRef.current;
      if (!currentConfig) return;
      const reservedKind = mediaKindFromPath(path);
      await runTrackedUpload(session, reservedKind, async () => {
        try {
          const saved = await importReferenceLocalPath(
            {
              projectID,
              nodeID,
              config: currentConfig,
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
          applyConfig(saved);
          setError("");
          clearMutationErrorState();
          return true;
        } catch (cause) {
          if (!isCurrentSession(session)) return false;
          if (isReferenceAdmissionRejectionError(cause)) {
            setNotice(
              cause instanceof Error
                ? cause.message
                : renderReferenceAdmissionReason({ reason_code: "media_not_accepted" }),
            );
            return true;
          }
          reportMutationError(cause, session);
          throw cause;
        }
      });
    },
    [
      applyConfig,
      clearMutationErrorState,
      isCurrentSession,
      nodeID,
      projectID,
      readOnlyRef,
      reportMutationError,
      runTrackedUpload,
      configRef,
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
    pendingReorders,
    reservedUploadKinds,
    changeReferenceRole,
    removeReferenceSlot,
    removeTextReference,
    reorder,
    addAsset,
    addCanvasNodeReference,
    addLibraryItem,
    addBrowserFile,
    addLocalPath,
    addLocalPathRef,
    waitForPendingUploads,
    resetUploadTracking,
    resetPendingReorders,
    createReorderChainAborter,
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
  const { messages } = useLocale();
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
      aria-label={messages.panelLinkedReferenceAriaLabel()}
    >
      <Link size={10} aria-hidden="true" />
    </span>
  );
}

const DEFAULT_SLOT_CAPTION_WIDTH = 54;

export interface SortableReferenceSlotProps {
  id: string;
  number: number;
  slot: ReferenceSlot;
  kind: string;
  displayName: string;
  suspended: boolean;
  readOnly: boolean;
  roles: string[];
  roleKinds: Record<string, string[]>;
  roleMeta?: Record<string, RoleMetadata>;
  orderedImageMode: boolean;
  highlighted?: boolean;
  reducedMotion?: boolean;
  registerSlotNode?: (id: string, node: HTMLElement | null) => void;
  onRoleChange: (role: string) => void;
  onRemove: () => void;
}

export function SortableReferenceSlot({
  id,
  number,
  slot,
  kind,
  displayName,
  suspended,
  readOnly,
  roles,
  roleKinds,
  roleMeta,
  orderedImageMode,
  highlighted = false,
  reducedMotion = false,
  registerSlotNode,
  onRoleChange,
  onRemove,
}: SortableReferenceSlotProps): ReactElement {
  const { messages } = useLocale();
  const sortable = useSortable({
    id,
    disabled: readOnly,
    transition: reducedMotion ? null : SORTABLE_TRANSITION,
  });
  const setSortableNodeRef = sortable.setNodeRef;
  const setNodeRef = useCallback(
    (node: HTMLElement | null) => {
      setSortableNodeRef(node);
      registerSlotNode?.(id, node);
    },
    [id, registerSlotNode, setSortableNodeRef],
  );
  const captionRef = useRef<HTMLDivElement>(null);
  const [captionWidth, setCaptionWidth] = useState(DEFAULT_SLOT_CAPTION_WIDTH);

  useLayoutEffect(() => {
    const element = captionRef.current;
    if (!element) return;
    const syncWidth = () => {
      const measured = element.clientWidth;
      if (measured > 0) {
        setCaptionWidth((current) => (Math.abs(current - measured) >= 0.5 ? measured : current));
      }
    };
    syncWidth();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncWidth);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const isDragActive = sortable.active !== null;
  const compatibleRoles = roles.filter(
    (role) => role === slot.role || roleKinds[role]?.includes(kind),
  );
  const chooseRole = !orderedImageMode && compatibleRoles.length > 1;
  const fixedRole = isFixedSemanticRole(slot.role, roleMeta);
  const captionLayout = fixedRole
    ? { text: roleLabel(slot.role), truncated: false }
    : truncateMiddleToWidth(displayName, captionWidth, (value) =>
        measureTextWidth(value, captionRef.current),
      );
  const tooltipText =
    displayName && (fixedRole || captionLayout.truncated || chooseRole) ? displayName : "";

  const dragHandle = (
    <div
      className={cn(
        "reference-slot-drag relative size-[54px] flex-none rounded-md outline-none",
        readOnly ? "cursor-default" : "cursor-grab active:cursor-grabbing",
      )}
      data-testid={`reference-slot-${number}-drag`}
      aria-label={messages.panelReferenceSlotAriaLabel(number)}
      {...sortable.attributes}
      {...sortable.listeners}
      tabIndex={readOnly && !tooltipText ? -1 : 0}
      aria-disabled={readOnly || undefined}
    >
      <MediaFrame
        radius="md"
        rim={false}
        className={cn(
          "reference-slot-visual size-[54px] flex-none border bg-interactive-subtle shadow-card-sm transition-shadow duration-160 ease-optical [&_img]:size-full [&_img]:object-cover [&_video]:size-full [&_video]:object-cover",
          highlighted
            ? "border-focus-ring ring-2 ring-inset ring-focus-ring"
            : "border-border-subtle",
        )}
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
    </div>
  );

  return (
    <article
      ref={setNodeRef}
      className={cn(
        "reference-slot group relative w-[54px] flex-none touch-none",
        readOnly && "is-readonly",
        sortable.isDragging && "is-dragging opacity-25",
      )}
      data-testid={`reference-slot-${number}`}
      data-slot-id={slot.id}
      data-slot-asset={slot.asset_id}
      data-ref-highlighted={highlighted ? "true" : undefined}
      aria-label={messages.panelReferenceSlotAriaLabel(number)}
      style={{
        transform: CSS.Translate.toString(sortable.transform),
        transition: sortable.transition,
      }}
    >
      {tooltipText ? (
        <Tooltip disabled={isDragActive}>
          <TooltipTrigger delay={0} render={dragHandle} />
          <TooltipContent side="top" align="center">
            {tooltipText}
          </TooltipContent>
        </Tooltip>
      ) : (
        dragHandle
      )}
      <div
        ref={captionRef}
        className={cn(
          "mt-0.5 flex min-h-[15px] w-[54px] items-center justify-center overflow-hidden text-[11px] leading-[15px] whitespace-nowrap tabular-nums",
          highlighted ? "text-ink-primary" : "text-ink-secondary",
        )}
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
              className="reference-slot-role min-h-[15px]! min-w-0! overflow-hidden border-0! bg-transparent! p-0! text-[11px]! leading-[15px]! text-inherit! hover:text-ink-primary! disabled:cursor-not-allowed disabled:opacity-55 [&>span]:min-w-0 [&>span]:truncate [&_.ui-select-icon]:hidden!"
              data-testid={`reference-slot-${number}-role`}
              aria-label={messages.panelReferenceSlotRoleAriaLabel(number)}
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
          <span className="reference-slot-role-label min-w-0 max-w-full truncate">
            {captionLayout.text}
          </span>
        )}
      </div>
      <button
        className={cn(
          "reference-slot-remove pointer-events-none absolute -top-[5px] -right-[5px] grid size-4 cursor-pointer place-items-center rounded-full border-0 bg-media-overlay p-0 text-ink-primary opacity-0 transition-opacity duration-160 ease-optical",
          !isDragActive &&
            "group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100",
          readOnly && "hidden",
        )}
        data-media-focus="inset"
        data-testid={`reference-slot-remove-${number}`}
        type="button"
        aria-label={messages.panelRemoveReferenceAriaLabel(number)}
        title={messages.panelRemoveReferenceTitle()}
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
  roles: string[];
  roleKinds: Record<string, string[]>;
  roleMeta?: Record<string, RoleMetadata>;
  sources?: Record<string, Node>;
  nameFor?: (sourceNodeID: string) => string | undefined;
  highlightedSlotID?: string | null;
  orderedImageMode: boolean;
  changeReferenceRole: (id: string, role: string) => void;
  removeReferenceSlot: (id: string) => void;
  activeSlotValue: ReferenceSlot | undefined;
  trailing?: ReactNode;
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
  roles,
  roleKinds,
  roleMeta,
  sources,
  nameFor,
  highlightedSlotID,
  orderedImageMode,
  changeReferenceRole,
  removeReferenceSlot,
  activeSlotValue,
  trailing,
}: ConfigurationReferencesProps): React.JSX.Element {
  const { locale, messages } = useLocale();
  const reducedMotion = usePrefersReducedMotion();
  const hasTrailing = Boolean(trailing);
  const displayNames = useMemo(
    () =>
      resolveReferenceDisplayNames(
        mediaSlots.map(({ slot }) => slot),
        { sources, nameFor, slotKind },
      ),
    [locale, mediaSlots, nameFor, slotKind, sources],
  );
  const { registerSlotNode, dropAnimation, handleDragStart, handleDragEnd, handleDragCancel } =
    useReferenceDragMotion({
      mediaSlots,
      readOnly,
      reducedMotion,
      dragStart,
      dragEnd,
      setActiveSlot,
    });
  const slots = (
    <div
      className={cn(
        "configuration-slots flex min-h-[54px] items-start gap-[9px] overflow-x-auto rounded-lg pt-2 pr-2 pb-1.5 pl-1.5 transition-shadow duration-160 ease-optical",
        hasTrailing ? "min-w-0 flex-1" : "shrink-0",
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
        className="reference-slot-add grid size-[54px] flex-none place-items-center rounded-md border border-dashed border-interactive-strong bg-interactive-subtle text-ink-secondary shadow-card-sm enabled:cursor-pointer enabled:hover:border-border-emphasis enabled:hover:bg-interactive-hover enabled:hover:text-ink-primary disabled:cursor-not-allowed disabled:border-border-subtle disabled:bg-interactive-subtle disabled:text-ink-muted disabled:opacity-45"
        data-testid="reference-slot-add"
        type="button"
        aria-label={messages.panelAddReference()}
        title={messages.panelAddReference()}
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
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
        onDragCancel={handleDragCancel}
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
              displayName={displayNames[position] ?? ""}
              suspended={suspended}
              readOnly={readOnly}
              roles={roles}
              roleKinds={roleKinds}
              roleMeta={roleMeta}
              orderedImageMode={orderedImageMode}
              highlighted={highlightedSlotID === id}
              reducedMotion={reducedMotion}
              registerSlotNode={registerSlotNode}
              onRoleChange={(role) => changeReferenceRole(id, role)}
              onRemove={() => removeReferenceSlot(id)}
            />
          ))}
        </SortableContext>
        {createPortal(
          <DragOverlay
            style={{ zIndex: 95, pointerEvents: "none" }}
            transition={reducedMotion ? "none" : overlayTransition}
            dropAnimation={reducedMotion ? null : dropAnimation}
          >
            {activeSlotValue ? (
              <MediaFrame
                radius="md"
                rim={false}
                aria-hidden="true"
                className="reference-slot-drag-overlay z-95 size-[54px] flex-none cursor-grabbing bg-interactive-subtle shadow-aperture-focused ring-1 ring-inset ring-focus-ring [&_img]:size-full [&_img]:object-cover [&_video]:size-full [&_video]:object-cover"
                data-testid="reference-slot-drag-overlay"
              >
                <MediaAssetVisual
                  kind={slotKind(activeSlotValue)}
                  media={activeSlotValue.media}
                  name={activeSlotValue.media?.name}
                  mode={slotKind(activeSlotValue) === "image" ? "thumbnail" : "icon"}
                />
                <LinkedReferenceBadge kind={activeSlotValue.kind} overlay />
              </MediaFrame>
            ) : null}
          </DragOverlay>,
          document.body,
        )}
      </DndContext>
    </div>
  );

  if (!hasTrailing) {
    return slots;
  }

  return (
    <div
      className="configuration-references-row flex min-w-0 shrink-0 items-center gap-2.5"
      data-testid="configuration-references-row"
    >
      {slots}
      {trailing}
    </div>
  );
});
