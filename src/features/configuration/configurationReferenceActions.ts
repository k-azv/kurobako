import type { FooterParameterPartition } from "@/features/configuration/draftHelpers";
import type { KeyedReferenceSlot } from "@/features/configuration/draftReferenceSlots";
import type { InputMode } from "@/mygo";
import type { SensorDescriptor, SensorOptions } from "@dnd-kit/core";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { KeyboardSensor, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { useEffect } from "react";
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
  referenceKindAdmission,
  referenceKindRejection,
  referenceMediaKinds,
  referenceRoleSlots,
  type ReferenceRoleSlot,
} from "./referenceAdmission";
import { type SelectedNodeAnchor } from "./NodeConfiguration";
import { useConfigurationLayout } from "./configurationPanelState";
import { useConfigurationUploads } from "./configurationUploads";

interface UseConfigurationSlotActionsOptions {
  readOnlyRef: RefObject<boolean>;
  suspendedRef: RefObject<boolean>;
  dock: RefObject<HTMLElement | null>;
  addLocalPathRef: RefObject<(path: string) => Promise<void>>;
  active: RefObject<boolean>;
  nodeDeleted: RefObject<boolean>;
  setError: Dispatch<SetStateAction<string>>;
  controller: NodeDraftController;
  slotTracker: DraftReferenceSlotTracker;
  isTextReference: (slot: ReferenceSlot) => boolean;
  setSubmitBlockedByDraftFailure: Dispatch<SetStateAction<boolean>>;
  setValidationIssues: Dispatch<SetStateAction<{ errors: string[]; warnings: string[] }>>;
  sourceTypes: Record<string, string>;
  nodeID: string;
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
  slotTracker,
  isTextReference,
  setSubmitBlockedByDraftFailure,
  setValidationIssues,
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
      void addLocalPathRef.current(path).catch((cause) => {
        if (active.current && !nodeDeleted.current) {
          setError(formatConfigurationError(cause));
        }
      });
    });
  }, []);

  const dispatchSlotEdit = async (command: ReferenceSlotEditCommand) => {
    if (!active.current || nodeDeleted.current || readOnlyRef.current) return;
    const value = controller.effectiveDraft();
    if (!value || !slotTracker.canApply(value, command, isTextReference)) return;
    setError("");
    setSubmitBlockedByDraftFailure(false);
    setValidationIssues({ errors: [], warnings: [] });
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
      slotTracker.sync(committed.draft, committed.meta, controller.effectiveDraft());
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
  active: RefObject<boolean>;
  nodeDeleted: RefObject<boolean>;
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
  active,
  nodeDeleted,
  setError,
}: UseConfigurationReferencesOptions) {
  const roleKinds = mode?.roles ?? {};
  const roles = Object.keys(roleKinds);
  const orderedImageMode = Boolean(draft?.ordered_image_mode);
  const referenceAdmission = draft?.reference_admission;
  const reservedKinds = controller.reservedKinds();
  const kindAdmissions = referenceMediaKinds.map((kind) =>
    referenceKindAdmission(referenceAdmission, kind, reservedKinds[kind] ?? 0),
  );
  const acceptedKinds = new Set(
    kindAdmissions.filter((kind) => kind.accepted).map((kind) => kind.kind),
  );

  const sourceTypes: Record<string, string> = {};
  for (const reference of node?.node_references ?? []) {
    sourceTypes[reference.source_node_id] = reference.source_type;
  }
  for (const [sourceID, source] of Object.entries(sources)) {
    sourceTypes[sourceID] = source.type;
  }

  const isTextReference = (slot: ReferenceSlot) =>
    slot.kind === "node_reference" && sourceTypes[slot.source_node_id] === "text";

  const keyedDraftReferences = slotTracker.resolve(draft?.references ?? []);
  const textSlots = keyedDraftReferences.filter(({ slot }) => isTextReference(slot));
  const mediaSlots = keyedDraftReferences.filter(({ slot }) => !isTextReference(slot));

  const slotKind = (slot: ReferenceSlot) => {
    const mime = slot.media?.mime_type ?? "";
    if (mime.startsWith("image/")) return "image";
    if (mime.startsWith("video/")) return "video";
    if (mime.startsWith("audio/")) return "audio";
    return sourceTypes[slot.source_node_id] ?? "image";
  };

  const referenceError = (kind: string): string => {
    const value = controller.effectiveDraft();
    return referenceKindRejection(value?.reference_admission, kind, controller.reservedKinds());
  };

  const remainingAcceptedKinds = kindAdmissions
    .filter((kind) => kind.canAdd)
    .map((kind) => kind.kind);
  const resolvedRoleSlots = referenceRoleSlots(
    mode,
    mediaSlots.map(({ slot }) => ({ role: slot.role, kind: slotKind(slot) })),
    reservedKinds,
  );
  const modeLabel = mode?.label || inputModeLabel(draft?.input_mode ?? "");

  const { addAsset, addLibraryItem } = createReferenceInsertActions({
    readOnlyRef,
    referenceError,
    sourceTypes,
    runDraftEdit,
    nodeID,
    controller,
    active,
    nodeDeleted,
    setError,
  });
  return {
    sourceTypes,
    referenceError,
    isTextReference,
    keyedDraftReferences,
    mediaSlots,
    slotKind,
    referenceAdmission,
    acceptedKinds,
    remainingAcceptedKinds,
    reservedKinds,
    referenceRoleSlots: resolvedRoleSlots,
    modeLabel,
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
  setValidationIssues: Dispatch<SetStateAction<{ errors: string[]; warnings: string[] }>>;
  reportDraftEditError: (cause: unknown) => void;
}

interface DraftPanelReferenceActionsResult {
  sourceTypes: Record<string, string>;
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
  reservedKinds: Record<string, number>;
  referenceRoleSlots: ReferenceRoleSlot[];
  modeLabel: string;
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
    sourceTypes,
    referenceError,
    isTextReference,
    keyedDraftReferences,
    mediaSlots,
    slotKind,
    referenceAdmission,
    acceptedKinds,
    remainingAcceptedKinds,
    reservedKinds,
    referenceRoleSlots,
    modeLabel,
    roles,
    roleKinds,
    orderedImageMode,
    textSlots,
    addAsset,
    addLibraryItem,
  } = useConfigurationReferences({ ...context, mode });

  const { addLocalPathRef, addBrowserFile, addLocalPath } = useConfigurationUploads({
    ...context,
    sourceTypes,
    referenceError,
  });

  const { reorder, sensors, changeReferenceRole, removeReferenceSlot, removeTextReference } =
    useConfigurationSlotActions({
      ...context,
      addLocalPathRef,
      isTextReference,
      sourceTypes,
    });
  return {
    sourceTypes,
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
    reservedKinds,
    referenceRoleSlots,
    modeLabel,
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
  sourceTypes: Record<string, string>;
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
  sourceTypes,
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
