import type { FooterParameterPartition } from "@/features/configuration/draftHelpers";
import type { KeyedReferenceSlot } from "@/features/configuration/draftReferenceSlots";
import type { InputMode } from "@/mygo";
import type { SensorDescriptor, SensorOptions } from "@dnd-kit/core";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { KeyboardSensor, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { onFileDrop } from "mygo-runtime";
import { formatConfigurationError } from "./ConfigurationControls";
import {
  Nodes,
  type AssetItem,
  type DraftReferenceAdmission,
  type ModelCapabilities,
  type Node,
  type NodeDraft,
  type ReferenceSlot,
} from "@/mygo";
import { isMediaKind } from "@/features/media/mediaAssets";
import { inputModeLabel } from "@/lib/presetCatalog";
import {
  claimDesktopFileDrop,
  firstMediaPath,
  isReferenceDropPoint,
} from "@/features/media/fileDrop";
import { DraftReferenceSlotTracker, type ReferenceSlotEditCommand } from "./draftReferenceSlots";
import type { DraftEditOptions, NodeDraftController } from "./nodeDraftController";
import { hasBlockingOverlay } from "@/lib/uiTargets";
import {
  referenceKindRejection,
  referenceQuotaEntries,
  referenceRoleSlots,
  type ReferenceRoleSlot,
} from "./referenceAdmission";
import { type SelectedNodeAnchor } from "./NodeConfiguration";
import { useConfigurationLayout, type ConfigurationDockLayout } from "./configurationPanelState";
import { useConfigurationUploads } from "./configurationUploads";

const EMPTY_ROLE_KINDS: Record<string, string[]> = {};
const EMPTY_ROLES: string[] = [];

function serializeReservedKinds(reservedKinds: Record<string, number>): string {
  return `${reservedKinds.image ?? 0}|${reservedKinds.video ?? 0}|${reservedKinds.audio ?? 0}`;
}

function partitionKeyedSlots(
  keyed: KeyedReferenceSlot[],
  isTextReference: (slot: ReferenceSlot) => boolean,
  slotKind: (slot: ReferenceSlot) => string,
) {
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

interface UseConfigurationSlotActionsOptions {
  readOnlyRef: RefObject<boolean>;
  suspendedRef: RefObject<boolean>;
  dock: RefObject<HTMLElement | null>;
  addLocalPathRef: RefObject<(path: string) => Promise<void>>;
  sessionID: RefObject<number>;
  isCurrentSession: (session: number) => boolean;
  setError: Dispatch<SetStateAction<string>>;
  controller: NodeDraftController;
  slotTracker: DraftReferenceSlotTracker;
  isTextReference: (slot: ReferenceSlot) => boolean;
  setSubmitBlockedByDraftFailure: Dispatch<SetStateAction<boolean>>;
  clearValidationIssues: () => void;
  sourceTypes: Record<string, string>;
  nodeID: string;
  reportDraftEditError: (cause: unknown, expectedSession?: number) => void;
}

function useConfigurationSlotActions({
  readOnlyRef,
  suspendedRef,
  dock,
  addLocalPathRef,
  sessionID,
  isCurrentSession,
  setError,
  controller,
  slotTracker,
  isTextReference,
  setSubmitBlockedByDraftFailure,
  clearValidationIssues,
  sourceTypes,
  nodeID,
  reportDraftEditError,
}: UseConfigurationSlotActionsOptions) {
  useEffect(() => {
    return onFileDrop((drop) => {
      if (hasBlockingOverlay()) return;
      if (
        readOnlyRef.current ||
        suspendedRef.current ||
        !isReferenceDropPoint(drop.x, drop.y, dock.current)
      ) {
        return;
      }
      const path = firstMediaPath(drop.paths);
      if (!path || !claimDesktopFileDrop(drop)) return;
      const session = sessionID.current;
      void addLocalPathRef.current(path).catch((cause) => {
        if (isCurrentSession(session)) {
          setError(formatConfigurationError(cause));
        }
      });
    });
  }, [addLocalPathRef, dock, isCurrentSession, readOnlyRef, sessionID, setError, suspendedRef]);

  const dispatchSlotEdit = useCallback(
    async (command: ReferenceSlotEditCommand) => {
      const session = sessionID.current;
      if (!isCurrentSession(session) || readOnlyRef.current) return;
      const value = controller.effectiveDraft();
      if (!value || !slotTracker.canApply(value, command, isTextReference)) return;
      setError("");
      setSubmitBlockedByDraftFailure(false);
      clearValidationIssues();
      try {
        const committed = await controller.applyReferenceSlotEdit(async (base) => {
          const prepared = slotTracker.planEdit(base, command, {
            isTextReference,
            sourceTypes,
          });
          if (!prepared) return undefined;
          const plannedDraft = await Nodes.planNodeDraftEdit(nodeID, prepared.request);
          return { draft: plannedDraft, meta: prepared.nextEntries };
        }, command.kind === "remove_text");
        if (!committed || !isCurrentSession(session)) return;
        slotTracker.sync(committed.draft, committed.meta, controller.effectiveDraft());
      } catch (cause) {
        reportDraftEditError(cause, session);
      }
    },
    [
      clearValidationIssues,
      controller,
      isCurrentSession,
      isTextReference,
      nodeID,
      readOnlyRef,
      reportDraftEditError,
      sessionID,
      setError,
      setSubmitBlockedByDraftFailure,
      slotTracker,
      sourceTypes,
    ],
  );

  const dispatchRef = useRef(dispatchSlotEdit);
  dispatchRef.current = dispatchSlotEdit;

  const changeReferenceRole = useCallback((id: string, role: string) => {
    void dispatchRef.current({ kind: "set_role", id, role });
  }, []);

  const removeReferenceSlot = useCallback((id: string) => {
    void dispatchRef.current({ kind: "remove_slot", id });
  }, []);

  const removeTextReference = useCallback((sourceNodeID: string) => {
    void dispatchRef.current({ kind: "remove_text", sourceNodeID });
  }, []);

  const reorder = useCallback((fromID: string, toID: string) => {
    if (fromID === toID) return;
    void dispatchRef.current({ kind: "reorder", fromID, toID });
  }, []);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );
  return { reorder, sensors, changeReferenceRole, removeReferenceSlot, removeTextReference };
}

interface UseConfigurationReferencesOptions {
  mode: InputMode | undefined;
  draft: NodeDraft | undefined;
  sources: Record<string, Node>;
  node: Node | undefined;
  slotTracker: DraftReferenceSlotTracker;
  controller: NodeDraftController;
  readOnlyRef: RefObject<boolean>;
  runDraftEdit: (
    plan: (base: NodeDraft) => NodeDraft | Promise<NodeDraft>,
    options?: DraftEditOptions,
  ) => Promise<NodeDraft | undefined>;
  nodeID: string;
  sessionID: RefObject<number>;
  isCurrentSession: (session: number) => boolean;
  setError: Dispatch<SetStateAction<string>>;
}

function useConfigurationReferences({
  mode,
  draft,
  sources,
  node,
  slotTracker,
  controller,
  readOnlyRef,
  runDraftEdit,
  nodeID,
  sessionID,
  isCurrentSession,
  setError,
}: UseConfigurationReferencesOptions) {
  const roleKinds = mode?.roles ?? EMPTY_ROLE_KINDS;
  const roles = useMemo(() => (mode?.roles ? Object.keys(mode.roles) : EMPTY_ROLES), [mode?.roles]);
  const orderedImageMode = Boolean(draft?.ordered_image_mode);
  const referenceAdmission = draft?.reference_admission;
  const rawReserved = controller.reservedKinds();
  const reservedKey = serializeReservedKinds(rawReserved);
  const reservedKinds = useMemo(
    () => rawReserved,
    // 仅在各类型预留计数实际变化时更新对象引用，确保提示词按键命中子组件 React.memo
    [reservedKey],
  );

  const sourceTypes = useMemo(() => {
    const mapped: Record<string, string> = {};
    for (const reference of node?.node_references ?? []) {
      mapped[reference.source_node_id] = reference.source_type;
    }
    for (const [sourceID, source] of Object.entries(sources)) {
      mapped[sourceID] = source.type;
    }
    return mapped;
  }, [node?.node_references, sources]);

  const isTextReference = useCallback(
    (slot: ReferenceSlot) =>
      slot.kind === "node_reference" && sourceTypes[slot.source_node_id] === "text",
    [sourceTypes],
  );

  const slotKind = useCallback(
    (slot: ReferenceSlot) => {
      const mime = slot.media?.mime_type ?? "";
      if (mime.startsWith("image/")) return "image";
      if (mime.startsWith("video/")) return "video";
      if (mime.startsWith("audio/")) return "audio";
      return sourceTypes[slot.source_node_id] ?? "image";
    },
    [sourceTypes],
  );

  const draftReferences = draft?.references;
  const { keyedDraftReferences, textSlots, mediaSlots, imageSlots } = useMemo(
    () =>
      partitionKeyedSlots(slotTracker.resolve(draftReferences ?? []), isTextReference, slotKind),
    [draftReferences, isTextReference, slotKind, slotTracker],
  );

  const referenceError = useCallback(
    (kind: string): string => {
      const value = controller.effectiveDraft();
      return referenceKindRejection(value?.reference_admission, kind, controller.reservedKinds());
    },
    [controller],
  );

  const resolvedRoleSlots = useMemo(
    () =>
      referenceRoleSlots(
        mode,
        mediaSlots.map(({ slot }) => ({ role: slot.role, kind: slotKind(slot) })),
        reservedKinds,
      ),
    [mediaSlots, mode, reservedKinds, slotKind],
  );

  const quotaEntries = useMemo(
    () => referenceQuotaEntries(referenceAdmission, reservedKinds),
    [referenceAdmission, reservedKinds],
  );

  const modeLabel = mode?.label || inputModeLabel(draft?.input_mode ?? "");

  const { addAsset, addLibraryItem } = useReferenceInsertActions({
    readOnlyRef,
    referenceError,
    sourceTypes,
    runDraftEdit,
    nodeID,
    controller,
    sessionID,
    isCurrentSession,
    setError,
  });

  return {
    sourceTypes,
    referenceError,
    isTextReference,
    keyedDraftReferences,
    mediaSlots,
    imageSlots,
    slotKind,
    referenceAdmission,
    reservedKinds,
    referenceRoleSlots: resolvedRoleSlots,
    quotaEntries,
    modeLabel,
    roles,
    roleKinds,
    orderedImageMode,
    textSlots,
    addAsset,
    addLibraryItem,
  };
}

export interface UseDraftPanelReferenceActionsInput {
  providerFocusFrame: RefObject<number | null>;
  active: RefObject<boolean>;
  sessionID: RefObject<number>;
  isCurrentSession: (session: number) => boolean;
  nodeDeleted: RefObject<boolean>;
  suspendedRef: RefObject<boolean>;
  dock: RefObject<HTMLElement | null>;
  noticeTimer: RefObject<ReturnType<typeof setTimeout> | undefined>;
  models: ModelCapabilities[];
  draft: NodeDraft | undefined;
  anchor: SelectedNodeAnchor;
  previousAnchorBounds: RefObject<{ bottom: number; drawerBottom: number | undefined }>;
  setDrawerTransition: Dispatch<SetStateAction<boolean>>;
  sources: Record<string, Node>;
  node: Node | undefined;
  slotTracker: DraftReferenceSlotTracker;
  controller: NodeDraftController;
  readOnlyRef: RefObject<boolean>;
  runDraftEdit: (
    plan: (base: NodeDraft) => NodeDraft | Promise<NodeDraft>,
    options?: DraftEditOptions,
  ) => Promise<NodeDraft | undefined>;
  nodeID: string;
  setError: Dispatch<SetStateAction<string>>;
  projectID: string;
  setSubmitBlockedByDraftFailure: Dispatch<SetStateAction<boolean>>;
  clearValidationIssues: () => void;
  reportDraftEditError: (cause: unknown, expectedSession?: number) => void;
}

export interface DraftPanelReferenceActionsResult {
  sourceTypes: Record<string, string>;
  reorder: (fromID: string, toID: string) => void;
  keyedDraftReferences: KeyedReferenceSlot[];
  mediaSlots: KeyedReferenceSlot[];
  imageSlots: KeyedReferenceSlot[];
  slotKind: (slot: ReferenceSlot) => string;
  referenceAdmission: DraftReferenceAdmission | undefined;
  layout: ConfigurationDockLayout;
  addBrowserFile: (file: File) => Promise<void>;
  addLocalPath: (path: string) => Promise<void>;
  model: ModelCapabilities | undefined;
  reservedKinds: Record<string, number>;
  referenceRoleSlots: ReferenceRoleSlot[];
  quotaEntries: { kind: "image" | "video" | "audio"; used: number; maximum: number }[];
  modeLabel: string;
  sensors: SensorDescriptor<SensorOptions>[];
  roles: string[];
  roleKinds: Record<string, string[]>;
  orderedImageMode: boolean;
  changeReferenceRole: (id: string, role: string) => void;
  removeReferenceSlot: (id: string) => void;
  textSlots: KeyedReferenceSlot[];
  removeTextReference: (sourceNodeID: string) => void;
  modelDisplay: { name: string; provider: string };
  restoreDockFocus: () => void;
  footerParameters: FooterParameterPartition;
  addAsset: (asset: { id: string; kind: string }) => Promise<void>;
  addLibraryItem: (item: AssetItem) => Promise<void>;
}

export function useDraftPanelReferenceActions(
  context: UseDraftPanelReferenceActionsInput,
): DraftPanelReferenceActionsResult {
  const { draft } = context;
  const { mode, layout, model, modelDisplay, restoreDockFocus, footerParameters } =
    useConfigurationLayout({
      providerFocusFrame: context.providerFocusFrame,
      active: context.active,
      nodeDeleted: context.nodeDeleted,
      suspendedRef: context.suspendedRef,
      dock: context.dock,
      noticeTimer: context.noticeTimer,
      models: context.models,
      providerID: draft?.provider_id ?? "",
      modelID: draft?.model_id ?? "",
      providerAvailable: draft?.provider_available ?? false,
      modelAvailable: draft?.model_available ?? false,
      inputMode: draft?.input_mode ?? "",
      hasDraft: Boolean(draft),
      anchor: context.anchor,
      previousAnchorBounds: context.previousAnchorBounds,
      setDrawerTransition: context.setDrawerTransition,
    });

  const references = useConfigurationReferences({ ...context, mode });

  const { addLocalPathRef, addBrowserFile } = useConfigurationUploads({
    sourceTypes: references.sourceTypes,
    controller: context.controller,
    nodeID: context.nodeID,
    readOnlyRef: context.readOnlyRef,
    referenceError: references.referenceError,
    nodeDeleted: context.nodeDeleted,
    projectID: context.projectID,
    setError: context.setError,
    sessionID: context.sessionID,
    isCurrentSession: context.isCurrentSession,
  });

  const addBrowserFileRef = useRef(addBrowserFile);
  addBrowserFileRef.current = addBrowserFile;
  const stableAddBrowserFile = useCallback((file: File) => addBrowserFileRef.current(file), []);
  const stableAddLocalPath = useCallback(
    (path: string) => addLocalPathRef.current(path),
    [addLocalPathRef],
  );

  const slotActions = useConfigurationSlotActions({
    ...context,
    addLocalPathRef,
    isTextReference: references.isTextReference,
    sourceTypes: references.sourceTypes,
  });

  return {
    sourceTypes: references.sourceTypes,
    reorder: slotActions.reorder,
    keyedDraftReferences: references.keyedDraftReferences,
    mediaSlots: references.mediaSlots,
    imageSlots: references.imageSlots,
    slotKind: references.slotKind,
    referenceAdmission: references.referenceAdmission,
    layout,
    addBrowserFile: stableAddBrowserFile,
    addLocalPath: stableAddLocalPath,
    model,
    reservedKinds: references.reservedKinds,
    referenceRoleSlots: references.referenceRoleSlots,
    quotaEntries: references.quotaEntries,
    modeLabel: references.modeLabel,
    sensors: slotActions.sensors,
    roles: references.roles,
    roleKinds: references.roleKinds,
    orderedImageMode: references.orderedImageMode,
    changeReferenceRole: slotActions.changeReferenceRole,
    removeReferenceSlot: slotActions.removeReferenceSlot,
    textSlots: references.textSlots,
    removeTextReference: slotActions.removeTextReference,
    modelDisplay,
    restoreDockFocus,
    footerParameters,
    addAsset: references.addAsset,
    addLibraryItem: references.addLibraryItem,
  };
}

interface UseReferenceInsertActionsOptions {
  readOnlyRef: RefObject<boolean>;
  referenceError: (kind: string) => string;
  sourceTypes: Record<string, string>;
  runDraftEdit: (
    plan: (base: NodeDraft) => NodeDraft | Promise<NodeDraft>,
    options?: DraftEditOptions,
  ) => Promise<NodeDraft | undefined>;
  nodeID: string;
  controller: NodeDraftController;
  sessionID: RefObject<number>;
  isCurrentSession: (session: number) => boolean;
  setError: Dispatch<SetStateAction<string>>;
}

function useReferenceInsertActions({
  readOnlyRef,
  referenceError,
  sourceTypes,
  runDraftEdit,
  nodeID,
  controller,
  sessionID,
  isCurrentSession,
  setError,
}: UseReferenceInsertActionsOptions) {
  const latest = useRef({
    referenceError,
    sourceTypes,
    runDraftEdit,
    nodeID,
    controller,
  });
  latest.current = { referenceError, sourceTypes, runDraftEdit, nodeID, controller };

  const addAsset = useCallback(
    async (asset: { id: string; kind: string }) => {
      if (readOnlyRef.current) return;
      const session = sessionID.current;
      const current = latest.current;
      const rejection = current.referenceError(asset.kind);
      if (rejection) throw new Error(rejection);
      const committed = await current.runDraftEdit(
        (base) =>
          Nodes.planNodeDraftEdit(current.nodeID, {
            operation: "add_independent_asset",
            draft: base,
            source_types: current.sourceTypes,
            asset_id: asset.id,
            kind: asset.kind,
            reserved_pending_kinds: current.controller.reservedKinds(),
          }),
        { restoreNodeReferences: false },
      );
      if (!committed && isCurrentSession(session)) {
        throw new Error("节点草稿已更新，请重试");
      }
    },
    [isCurrentSession, readOnlyRef, sessionID],
  );

  const addLibraryItem = useCallback(
    async (item: AssetItem) => {
      if (readOnlyRef.current) return;
      const session = sessionID.current;
      const current = latest.current;
      if (!isMediaKind(item.kind) || !item.blob_id) {
        throw new Error("该资源库条目不能作为参考素材");
      }
      const rejection = current.referenceError(item.kind);
      if (rejection) throw new Error(rejection);
      await current.controller.applyServerDraft(async (expectedRevision, baseDraft, signal) => {
        // 重试不变量：异步准入查询返回后，只有预留计数与查询时一致才可提交；
        // signal 隔离外部重置与冲突，预留的释放和保留由草稿控制器负责
        while (true) {
          const reserved = current.controller.reservedKinds();
          const assessment = await Nodes.assessDraftReferenceAdmission(current.nodeID, {
            draft: baseDraft,
            source_types: current.sourceTypes,
            kind: item.kind,
            reserved_pending_kinds: reserved,
          });
          if (signal.aborted) throw signal.reason ?? new Error("节点草稿已重置");
          if ((current.controller.reservedKinds()[item.kind] ?? 0) !== (reserved[item.kind] ?? 0)) {
            continue;
          }
          if (!assessment.allowed || !assessment.role) {
            throw new Error(assessment.reason || "没有可用的参考角色");
          }
          return Nodes.addDraftLibraryReference(
            current.nodeID,
            expectedRevision,
            item.id,
            assessment.role,
          );
        }
      });
      if (isCurrentSession(session)) {
        setError("");
      }
    },
    [isCurrentSession, readOnlyRef, sessionID, setError],
  );

  return { addAsset, addLibraryItem };
}
