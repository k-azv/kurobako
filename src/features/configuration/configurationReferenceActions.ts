import type { FooterParameterPartition } from "@/features/configuration/draftHelpers";
import type { KeyedReferenceSlot } from "@/features/configuration/draftReferenceSlots";
import type { InputMode } from "@/mygo";
import type { SensorDescriptor, SensorOptions } from "@dnd-kit/core";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { KeyboardSensor, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { useEffect, useMemo } from "react";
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
import { isMediaKind, mediaKindLabel } from "@/features/media/mediaAssets";
import {
  claimDesktopFileDrop,
  firstMediaPath,
  isReferenceDropPoint,
} from "@/features/media/fileDrop";
import { DraftReferenceSlotTracker, type ReferenceSlotEditCommand } from "./draftReferenceSlots";
import type { DraftEditOptions, NodeDraftController } from "./nodeDraftController";
import { hasBlockingOverlay } from "@/lib/uiTargets";
import { quotaKinds } from "./configurationReferences";
import { type SelectedNodeAnchor } from "./NodeConfiguration";
import { useConfigurationLayout } from "./configurationPanelState";
import { createConfigurationUploads } from "./configurationUploads";

function assessAdmissionFromView(
  admission: DraftReferenceAdmission | undefined,
  kind: string,
  reservedPendingKinds: Record<string, number>,
): string {
  if (!admission?.ready) return "节点草稿尚未加载";
  const kindAdmission = admission.kinds[kind];
  if (!kindAdmission?.accepted) return "当前输入模式不接受该媒体类型";
  if (
    kindAdmission.has_limit &&
    kindAdmission.used + (reservedPendingKinds[kind] ?? 0) + 1 > kindAdmission.limit
  ) {
    return `该输入模式最多支持 ${kindAdmission.limit} 个${mediaKindLabel(kind)}参考`;
  }
  if (!kindAdmission.role_available) return "没有可用的参考角色";
  return "";
}

interface UseConfigurationSlotActionsOptions {
  readOnlyRef: RefObject<boolean>;
  suspendedRef: RefObject<boolean>;
  dock: RefObject<HTMLElement | null>;
  addLocalPathRef: RefObject<(path: string) => Promise<void>>;
  active: RefObject<boolean>;
  nodeDeleted: RefObject<boolean>;
  setError: Dispatch<SetStateAction<string>>;
  controller: NodeDraftController;
  current: RefObject<NodeDraft | undefined>;
  slotTracker: DraftReferenceSlotTracker;
  isTextReference: (slot: ReferenceSlot) => boolean;
  setSubmitBlockedByDraftFailure: Dispatch<SetStateAction<boolean>>;
  setValidationIssues: Dispatch<SetStateAction<{ errors: string[]; warnings: string[] }>>;
  snapshotSourceTypes: () => Record<string, string>;
  nodeID: string;
  setDraft: (value: NodeDraft | undefined) => void;
  reportDraftEditError: (cause: unknown) => void;
}

function useConfigurationSlotActions({
  readOnlyRef,
  suspendedRef,
  dock,
  addLocalPathRef,
  active,
  nodeDeleted,
  setError,
  controller,
  current,
  slotTracker,
  isTextReference,
  setSubmitBlockedByDraftFailure,
  setValidationIssues,
  snapshotSourceTypes,
  nodeID,
  setDraft,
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
      void addLocalPathRef.current(path).catch((cause) => {
        if (active.current && !nodeDeleted.current) {
          setError(formatConfigurationError(cause));
        }
      });
    });
  }, []);

  const dispatchSlotEdit = async (command: ReferenceSlotEditCommand) => {
    if (!active.current || nodeDeleted.current || readOnlyRef.current) return;
    const value = controller.effectiveDraft() ?? current.current;
    if (!value || !slotTracker.canApply(value, command, isTextReference)) return;
    setError("");
    setSubmitBlockedByDraftFailure(false);
    setValidationIssues({ errors: [], warnings: [] });
    const sourceTypes = snapshotSourceTypes();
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
      if (!committed || !active.current || nodeDeleted.current) return;
      const live = controller.effectiveDraft();
      if (live) setDraft(live);
      slotTracker.sync(committed.draft, committed.meta, live);
    } catch (cause) {
      reportDraftEditError(cause);
    }
  };

  const changeReferenceRole = (id: string, role: string) =>
    void dispatchSlotEdit({ kind: "set_role", id, role });

  const removeReferenceSlot = (id: string) => void dispatchSlotEdit({ kind: "remove_slot", id });

  const removeTextReference = (sourceNodeID: string) =>
    void dispatchSlotEdit({ kind: "remove_text", sourceNodeID });

  const reorder = (fromID: string, toID: string) => {
    if (fromID === toID) return;
    void dispatchSlotEdit({ kind: "reorder", fromID, toID });
  };

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );
  return { reorder, sensors, changeReferenceRole, removeReferenceSlot, removeTextReference };
}

interface CreateConfigurationReferenceActionsOptions {
  mode: InputMode | undefined;
  draft: NodeDraft | undefined;
  sources: Record<string, Node>;
  node: Node | undefined;
  slotTracker: DraftReferenceSlotTracker;
  modelsRef: RefObject<ModelCapabilities[]>;
  controller: NodeDraftController;
  current: RefObject<NodeDraft | undefined>;
  readOnlyRef: RefObject<boolean>;
  runDraftEdit: (
    plan: (base: NodeDraft) => NodeDraft | Promise<NodeDraft>,
    options?: DraftEditOptions,
  ) => Promise<NodeDraft | undefined>;
  nodeID: string;
  active: RefObject<boolean>;
  nodeDeleted: RefObject<boolean>;
  setError: Dispatch<SetStateAction<string>>;
}

function createConfigurationReferenceActions({
  mode,
  draft,
  sources,
  node,
  slotTracker,
  modelsRef,
  controller,
  current,
  readOnlyRef,
  runDraftEdit,
  nodeID,
  active,
  nodeDeleted,
  setError,
}: CreateConfigurationReferenceActionsOptions) {
  const roleKinds = mode?.roles ?? {};
  const roles = Object.keys(roleKinds);
  const orderedImageMode = Boolean(draft?.ordered_image_mode);
  const referenceAdmission = draft?.reference_admission;
  const acceptedKinds = useMemo(
    () =>
      referenceAdmission?.ready
        ? new Set<string>(
            quotaKinds.filter((kind) => referenceAdmission.kinds[kind]?.accepted === true),
          )
        : new Set<string>(),
    [referenceAdmission],
  );

  const sourceType = (slot: ReferenceSlot) =>
    sources[slot.source_node_id]?.type ??
    node?.node_references.find((reference) => reference.source_node_id === slot.source_node_id)
      ?.source_type;

  const isTextReference = (slot: ReferenceSlot) =>
    slot.kind === "node_reference" && sourceType(slot) === "text";

  const keyedDraftReferences = slotTracker.resolve(draft?.references ?? []);
  const textSlots = keyedDraftReferences.filter(({ slot }) => isTextReference(slot));
  const mediaSlots = keyedDraftReferences.filter(({ slot }) => !isTextReference(slot));

  const slotKind = (slot: ReferenceSlot) => {
    const mime = slot.media?.mime_type ?? "";
    if (mime.startsWith("image/")) return "image";
    if (mime.startsWith("video/")) return "video";
    if (mime.startsWith("audio/")) return "audio";
    return sourceType(slot) ?? "image";
  };

  const resolveDraftMode = (targetDraft: NodeDraft) => {
    const model = modelsRef.current.find(
      (candidate) =>
        candidate.provider_id === targetDraft.provider_id && candidate.id === targetDraft.model_id,
    );
    const mode = model?.modes.find((candidate) => candidate.id === targetDraft.input_mode);
    return { model, mode };
  };

  const snapshotSourceTypes = () => {
    const sourceTypes: Record<string, string> = {};
    for (const reference of node?.node_references ?? []) {
      sourceTypes[reference.source_node_id] = reference.source_type;
    }
    for (const [sourceID, source] of Object.entries(sources)) {
      sourceTypes[sourceID] = source.type;
    }
    return sourceTypes;
  };

  const referenceError = (kind: string): string => {
    const value = controller.effectiveDraft() ?? current.current;
    return assessAdmissionFromView(value?.reference_admission, kind, controller.reservedKinds());
  };

  const remainingAcceptedKinds = [...acceptedKinds].filter((kind) => !referenceError(kind));

  const { addAsset, addLibraryItem } = createReferenceInsertActions({
    readOnlyRef,
    referenceError,
    snapshotSourceTypes,
    runDraftEdit,
    nodeID,
    controller,
    active,
    nodeDeleted,
    setError,
  });
  return {
    snapshotSourceTypes,
    referenceError,
    isTextReference,
    resolveDraftMode,
    keyedDraftReferences,
    mediaSlots,
    slotKind,
    referenceAdmission,
    acceptedKinds,
    remainingAcceptedKinds,
    roles,
    roleKinds,
    orderedImageMode,
    textSlots,
    addAsset,
    addLibraryItem,
  };
}

interface UseDraftPanelReferenceActionsInput {
  providerFocusFrame: RefObject<number | null>;
  active: RefObject<boolean>;
  nodeDeleted: RefObject<boolean>;
  suspendedRef: RefObject<boolean>;
  dock: RefObject<HTMLElement | null>;
  noticeTimer: RefObject<number | undefined>;
  models: ModelCapabilities[];
  draft: NodeDraft | undefined;
  anchor: SelectedNodeAnchor;
  previousAnchorBounds: RefObject<{ bottom: number; drawerBottom: number | undefined }>;
  setDrawerTransition: Dispatch<SetStateAction<boolean>>;
  sources: Record<string, Node>;
  node: Node | undefined;
  slotTracker: DraftReferenceSlotTracker;
  modelsRef: RefObject<ModelCapabilities[]>;
  controller: NodeDraftController;
  current: RefObject<NodeDraft | undefined>;
  readOnlyRef: RefObject<boolean>;
  runDraftEdit: (
    plan: (base: NodeDraft) => NodeDraft | Promise<NodeDraft>,
    options?: DraftEditOptions,
  ) => Promise<NodeDraft | undefined>;
  nodeID: string;
  setError: Dispatch<SetStateAction<string>>;
  projectID: string;
  setSubmitBlockedByDraftFailure: Dispatch<SetStateAction<boolean>>;
  setValidationIssues: Dispatch<SetStateAction<{ errors: string[]; warnings: string[] }>>;
  setDraft: (value: NodeDraft | undefined) => void;
  reportDraftEditError: (cause: unknown) => void;
}

interface DraftPanelReferenceActionsResult {
  snapshotSourceTypes: () => Record<string, string>;
  resolveDraftMode: (targetDraft: NodeDraft) => {
    model: ModelCapabilities | undefined;
    mode: InputMode | undefined;
  };
  reorder: (fromID: string, toID: string) => void;
  keyedDraftReferences: KeyedReferenceSlot[];
  mediaSlots: KeyedReferenceSlot[];
  slotKind: (slot: ReferenceSlot) => string;
  referenceAdmission: DraftReferenceAdmission | undefined;
  layout: {
    left: number;
    top?: number;
    bottom?: number;
    width: number;
    maxHeight: number;
    placement: "above" | "below" | "viewport";
  };
  addBrowserFile: (file: File) => Promise<void>;
  addLocalPath: (path: string) => Promise<void>;
  model: ModelCapabilities | undefined;
  acceptedKinds: Set<string>;
  remainingAcceptedKinds: string[];
  referenceError: (kind: string) => string;
  sensors: SensorDescriptor<SensorOptions>[];
  roles: string[];
  roleKinds: Record<string, string[]>;
  orderedImageMode: boolean;
  changeReferenceRole: (id: string, role: string) => undefined;
  removeReferenceSlot: (id: string) => undefined;
  textSlots: KeyedReferenceSlot[];
  removeTextReference: (sourceNodeID: string) => undefined;
  modelDisplay: { name: string; provider: string };
  restoreDockFocus: () => void;
  footerParameters: FooterParameterPartition;
  addAsset: (asset: { id: string; kind: string }) => Promise<void>;
  addLibraryItem: (item: AssetItem) => Promise<void>;
}

export function useDraftPanelReferenceActions(
  context: UseDraftPanelReferenceActionsInput,
): DraftPanelReferenceActionsResult {
  const { mode, layout, model, modelDisplay, restoreDockFocus, footerParameters } =
    useConfigurationLayout(context);
  const {
    snapshotSourceTypes,
    referenceError,
    isTextReference,
    resolveDraftMode,
    keyedDraftReferences,
    mediaSlots,
    slotKind,
    referenceAdmission,
    acceptedKinds,
    remainingAcceptedKinds,
    roles,
    roleKinds,
    orderedImageMode,
    textSlots,
    addAsset,
    addLibraryItem,
  } = createConfigurationReferenceActions({ ...context, mode });

  const { addLocalPathRef, addBrowserFile, addLocalPath } = createConfigurationUploads({
    ...context,
    snapshotSourceTypes,
    referenceError,
  });

  const { reorder, sensors, changeReferenceRole, removeReferenceSlot, removeTextReference } =
    useConfigurationSlotActions({
      ...context,
      addLocalPathRef,
      isTextReference,
      snapshotSourceTypes,
    });
  return {
    snapshotSourceTypes,
    resolveDraftMode,
    reorder,
    keyedDraftReferences,
    mediaSlots,
    slotKind,
    referenceAdmission,
    layout,
    addBrowserFile,
    addLocalPath,
    model,
    acceptedKinds,
    remainingAcceptedKinds,
    referenceError,
    sensors,
    roles,
    roleKinds,
    orderedImageMode,
    changeReferenceRole,
    removeReferenceSlot,
    textSlots,
    removeTextReference,
    modelDisplay,
    restoreDockFocus,
    footerParameters,
    addAsset,
    addLibraryItem,
  };
}

interface CreateReferenceInsertActionsOptions {
  readOnlyRef: RefObject<boolean>;
  referenceError: (kind: string) => string;
  snapshotSourceTypes: () => Record<string, string>;
  runDraftEdit: (
    plan: (base: NodeDraft) => NodeDraft | Promise<NodeDraft>,
    options?: DraftEditOptions,
  ) => Promise<NodeDraft | undefined>;
  nodeID: string;
  controller: NodeDraftController;
  active: RefObject<boolean>;
  nodeDeleted: RefObject<boolean>;
  setError: Dispatch<SetStateAction<string>>;
}

function createReferenceInsertActions({
  readOnlyRef,
  referenceError,
  snapshotSourceTypes,
  runDraftEdit,
  nodeID,
  controller,
  active,
  nodeDeleted,
  setError,
}: CreateReferenceInsertActionsOptions) {
  const addAsset = async (asset: { id: string; kind: string }) => {
    if (readOnlyRef.current) return;
    const rejection = referenceError(asset.kind);
    if (rejection) throw new Error(rejection);
    const sourceTypes = snapshotSourceTypes();
    const committed = await runDraftEdit(
      (base) =>
        Nodes.planNodeDraftEdit(nodeID, {
          operation: "add_independent_asset",
          draft: base,
          source_types: sourceTypes,
          asset_id: asset.id,
          kind: asset.kind,
          reserved_pending_kinds: controller.reservedKinds(),
        }),
      { restoreNodeReferences: false },
    );
    if (!committed && active.current && !nodeDeleted.current) {
      throw new Error("节点草稿已更新，请重试");
    }
  };

  const addLibraryItem = async (item: AssetItem) => {
    if (readOnlyRef.current) return;
    if (!isMediaKind(item.kind) || !item.blob_id) {
      throw new Error("该资源库条目不能作为参考素材");
    }
    const rejection = referenceError(item.kind);
    if (rejection) throw new Error(rejection);
    await controller.applyServerDraft(async (expectedRevision, baseDraft, signal) => {
      const sourceTypes = snapshotSourceTypes();
      // 重试不变量：异步准入查询返回后，只有预留计数与查询时一致才可提交；
      // signal 隔离外部重置与冲突，预留的释放和保留由草稿控制器负责
      while (true) {
        const reserved = controller.reservedKinds();
        const assessment = await Nodes.assessDraftReferenceAdmission(nodeID, {
          draft: baseDraft,
          source_types: sourceTypes,
          kind: item.kind,
          reserved_pending_kinds: reserved,
        });
        if (signal.aborted) throw signal.reason ?? new Error("节点草稿已重置");
        if ((controller.reservedKinds()[item.kind] ?? 0) !== (reserved[item.kind] ?? 0)) {
          continue;
        }
        if (!assessment.allowed || !assessment.role) {
          throw new Error(assessment.reason || "没有可用的参考角色");
        }
        return Nodes.addDraftLibraryReference(nodeID, expectedRevision, item.id, assessment.role);
      }
    });
    setError("");
  };
  return { addAsset, addLibraryItem };
}
