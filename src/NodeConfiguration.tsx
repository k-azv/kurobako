import {
  closestCenter,
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  arrayMove,
  horizontalListSortingStrategy,
  sortableKeyboardCoordinates,
  SortableContext,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
} from "react";
import { createPortal } from "react-dom";
import type { SelectRootProps } from "@base-ui/react/select";
import { onFileDrop } from "mygo-runtime";
import {
  ArrowUp,
  AudioLines,
  ChevronDown,
  CircleAlert,
  Ellipsis,
  Film,
  ImageIcon,
  LoaderCircle,
  Plus,
  RefreshCw,
  Search,
  Server,
  XIcon,
} from "./components/ui/icons";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./components/ui/select";
import { MediaAssetVisual } from "./components/canvas/MediaAssetVisual";
import { PromptEditor } from "./components/canvas/PromptEditor";
import { ReferencePicker } from "./components/canvas/ReferencePicker";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "./components/ui/popover";
import { ProviderManagerDialog } from "./components/providers/ProviderManagerDialog";
import {
  Assets,
  events,
  Generation,
  MediaFiles,
  Nodes,
  type Asset,
  type AssetItem,
  type ModelCapabilities,
  type Node,
  type NodeDraft,
  type Parameter,
  type ParameterConstraint,
  type ParameterOption,
  type ReferenceSlot,
  type TaskSummary,
} from "./mygo";
import {
  droppedMediaFromDataTransfer,
  hasDraggedFiles,
  isMediaKind,
  mediaFileFrom,
  mediaKindFromFile,
  mediaKindFromPath,
  mediaKindLabel,
  roleLabel,
  uploadBrowserMedia,
} from "./mediaAssets";
import {
  assessReferenceAddition,
  cloneDraft,
  footerDesiredWidth,
  footerMaxWidth,
  footerMinimumWidth,
  normalizeOrderedImageReferences,
  orderedImageRoles,
  partitionFooterParametersForViewport,
  referencesDiffer,
} from "./draftHelpers";
import {
  claimDesktopFileDrop,
  claimDomFileDrop,
  firstMediaPath,
  isReferenceDropPoint,
} from "./fileDrop";
import type { SelectedNodeAnchor } from "./Canvas";
import { isMissingNode, translateSubmitError } from "./errorMessages";
import type {
  DraftEditOptions,
  NodeDraftController,
} from "./nodeDraftController";
import {
  hasBlockingOverlay,
  isTextEntryTarget,
  isUndoShortcut,
  shouldIsolateOverlayUndo,
} from "./uiTargets";
import {
  TASK_ACTION_LABELS,
  taskAllowedActions,
  taskFailureMessage,
  taskStatusLabel,
  type TaskAction,
} from "./taskState";

const nodeTypes = [
  { value: "text", label: "文本" },
  { value: "image", label: "图片" },
  { value: "video", label: "视频" },
  { value: "audio", label: "音频" },
];

const configurationGap = 12;
const configurationMargin = 16;
const configurationMinimumHeight = 220;
const quotaKinds = ["image", "video", "audio"] as const;
type QuotaKind = (typeof quotaKinds)[number];
type SlotKeyEntry = { id: string; identity: string };

const quotaIcons = {
  image: ImageIcon,
  video: Film,
  audio: AudioLines,
};

const quotaLabels: Record<QuotaKind, string> = {
  image: "图片参考",
  video: "视频参考",
  audio: "音频参考",
};

export function NodeConfiguration({
  nodeID,
  projectID,
  anchor,
  controller,
  suspended,
  activeTask,
  failureTask,
  pendingTaskAction,
  onTaskAction,
  enqueue,
  close,
  closeCanvasLayer,
}: {
  nodeID: string;
  projectID: string;
  anchor: SelectedNodeAnchor;
  controller: NodeDraftController;
  suspended: boolean;
  activeTask?: TaskSummary;
  failureTask: TaskSummary | null;
  pendingTaskAction?: TaskAction;
  onTaskAction?: (action: TaskAction, taskID: string) => Promise<void> | void;
  enqueue: (work: () => Promise<void>) => Promise<void>;
  close: () => void;
  closeCanvasLayer: () => void;
}) {
  const dock = useRef<HTMLElement>(null);
  const current = useRef<NodeDraft | undefined>(undefined);
  const [controllerState, setControllerState] = useState(
    controller.snapshot,
  );
  const handledRefreshEpoch = useRef(controllerState.refreshEpoch);
  const lastConflictNotice = useRef("");
  const providersWereOpen = useRef(false);
  const modelsRef = useRef<ModelCapabilities[]>([]);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const active = useRef(true);
  const nodeDeleted = useRef(false);
  const deletedSources = useRef(new Set<string>());
  const enqueueRef = useRef(enqueue);
  const closeRef = useRef(close);
  const closeCanvasLayerRef = useRef(closeCanvasLayer);
  const suspendedRef = useRef(suspended);
  enqueueRef.current = enqueue;
  closeRef.current = close;
  closeCanvasLayerRef.current = closeCanvasLayer;
  suspendedRef.current = suspended;

  const closeDeletedNode = useCallback(() => {
    if (nodeDeleted.current) return;
    nodeDeleted.current = true;
    if (noticeTimer.current) {
      clearTimeout(noticeTimer.current);
      noticeTimer.current = undefined;
    }
    closeRef.current();
  }, []);

  const closeIfMissingNode = useCallback(
    (cause: unknown) => {
      if (!isMissingNode(cause)) return false;
      closeDeletedNode();
      return true;
    },
    [closeDeletedNode],
  );

  const [node, setNode] = useState<Node>();
  const [draft, setDraftState] = useState<NodeDraft>();
  const [models, setModels] = useState<ModelCapabilities[]>([]);
  modelsRef.current = models;
  const [sources, setSources] = useState<Record<string, Node>>({});
  const [pickerOpen, setPickerOpen] = useState(false);
  const [providersOpen, setProvidersOpen] = useState(false);
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [error, setError] = useState("");
  const [validationIssues, setValidationIssues] = useState<{
    errors: string[];
    warnings: string[];
  }>({ errors: [], warnings: [] });
  const [notice, setNotice] = useState("");
  const [drawerTransition, setDrawerTransition] = useState(false);
  const previousAnchorBounds = useRef({
    bottom: anchor.bottom,
    drawerBottom: anchor.drawerBottom,
  });
  const [dropHover, setDropHover] = useState(false);
  const [activeSlot, setActiveSlot] = useState<string | null>(null);
  const slotKeys = useRef<{
    next: number;
    entries: SlotKeyEntry[];
    bySlot: WeakMap<ReferenceSlot, string>;
  }>({
    next: 0,
    entries: [],
    bySlot: new WeakMap(),
  });
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const resumedFromSuspension = useRef(false);
  const readOnly = Boolean(activeTask) || submitting;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly || submittingRef.current;

  const setDraft = useCallback((value: NodeDraft | undefined) => {
    current.current = value;
    setDraftState(value);
  }, []);

  useEffect(
    () =>
      controller.subscribe(() => {
        setControllerState(controller.snapshot);
      }),
    [controller],
  );

  const load = useCallback(async () => {
    const [nodeRecord, draftValue] = await Promise.all([
      Nodes.getNode(nodeID),
      Nodes.getNodeDraft(nodeID),
    ]);
    if (!active.current || nodeDeleted.current) return;
    const available = await Generation.listModels(nodeRecord.type);
    if (!active.current || nodeDeleted.current) return;
    controller.initialize(draftValue);
    setNode(nodeRecord);
    setModels(available);
    setDraft(controller.effectiveDraft() ?? draftValue);
    setError("");
  }, [controller, nodeID, setDraft]);

  const loadSources = useCallback(async (sourceIDs: string[]) => {
    if (!active.current || nodeDeleted.current) return;
    const liveIDs = sourceIDs.filter(
      (sourceID) => !deletedSources.current.has(sourceID),
    );
    if (!liveIDs.length) {
      setSources({});
      return;
    }
    const settled = await Promise.allSettled(
      liveIDs.map((sourceID) => Nodes.getNode(sourceID)),
    );
    if (!active.current || nodeDeleted.current) return;
    const records = settled.flatMap((result) =>
      result.status === "fulfilled" &&
      !deletedSources.current.has(result.value.id)
        ? [result.value]
        : [],
    );
    setSources(
      Object.fromEntries(records.map((record) => [record.id, record])),
    );
  }, []);

  const referenceKey = useMemo(
    () =>
      (draft?.references ?? [])
        .filter((slot) => slot.kind === "node_reference")
        .map((slot) => slot.source_node_id)
        .sort()
        .join("|"),
    [draft?.references],
  );

  useEffect(() => {
    active.current = true;
    void load().catch((cause) => {
      if (!active.current || nodeDeleted.current) return;
      if (closeIfMissingNode(cause)) return;
      setError(message(cause));
    });
    return () => {
      active.current = false;
    };
  }, [closeIfMissingNode, load]);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (!suspendedRef.current) {
        dock.current?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  useLayoutEffect(() => {
    if (suspended) {
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && dock.current?.contains(focused)) {
        focused.blur();
      }
      setPickerOpen(false);
      setDropHover(false);
      setActiveSlot(null);
      resumedFromSuspension.current = true;
      return;
    }
    if (!resumedFromSuspension.current) return;
    resumedFromSuspension.current = false;
    const frame = requestAnimationFrame(() => {
      if (!suspendedRef.current) {
        dock.current?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [suspended]);

  useEffect(() => {
    if (!readOnly) return;
    setPickerOpen(false);
    setModelPopoverOpen(false);
    setActiveSlot(null);
    setDropHover(false);
  }, [readOnly]);

  const refreshFromServer = useCallback(async () => {
    if (!controller.canRefresh()) {
      controller.deferRefresh();
      return;
    }
    const [nodeRecord, latest] = await Promise.all([
      Nodes.getNode(nodeID),
      Nodes.getNodeDraft(nodeID),
    ]);
    if (!active.current || nodeDeleted.current) return;
    const available = await Generation.listModels(nodeRecord.type);
    if (!active.current || nodeDeleted.current) return;
    if (!controller.syncFromServer(latest)) {
      controller.deferRefresh();
      return;
    }
    setNode(nodeRecord);
    setModels(available);
    const value = controller.effectiveDraft() ?? latest;
    setDraft(value);
    setValidationIssues({ errors: [], warnings: [] });
    await loadSources(
      value.references
        .filter((slot) => slot.kind === "node_reference")
        .map((slot) => slot.source_node_id),
    );
  }, [controller, loadSources, nodeID, setDraft]);

  useEffect(() => {
    const sourceIDs = new Set(
      referenceKey ? referenceKey.split("|") : [],
    );
    return events.resourceChanged.on((change) => {
      if (!active.current || nodeDeleted.current) return;
      if (
        change.resource === "node" &&
        change.kind === "deleted" &&
        change.id === nodeID
      ) {
        closeDeletedNode();
        return;
      }
      if (
        change.resource !== "node" &&
        change.resource !== "asset" &&
        change.resource !== "provider"
      ) {
        return;
      }
      if (
        change.resource === "node" &&
        change.kind === "deleted" &&
        change.id &&
        sourceIDs.has(change.id)
      ) {
        const deletedID = change.id;
        deletedSources.current.add(deletedID);
        setSources((current) => {
          const next = { ...current };
          delete next[deletedID];
          return next;
        });
      }
      if (
        change.resource === "node" &&
        change.id &&
        change.id !== nodeID &&
        !sourceIDs.has(change.id)
      ) {
        return;
      }
      if (!controller.canRefresh()) {
        controller.deferRefresh();
        return;
      }
      void enqueueRef
        .current(async () => {
          try {
            await refreshFromServer();
          } catch (cause) {
            if (!active.current || nodeDeleted.current) return;
            if (closeIfMissingNode(cause)) return;
            setError(message(cause));
          }
        })
        .catch(() => {});
    });
  }, [
    closeDeletedNode,
    closeIfMissingNode,
    controller,
    nodeID,
    referenceKey,
    refreshFromServer,
  ]);

  useEffect(() => {
    if (!active.current || nodeDeleted.current) return;
    const ids = [...new Set(referenceKey ? referenceKey.split("|") : [])];
    void loadSources(ids);
  }, [loadSources, referenceKey]);

  const reportDraftEditError = (cause: unknown) => {
    if (
      !active.current ||
      nodeDeleted.current
    ) {
      return;
    }
    if (closeIfMissingNode(cause)) return;
    setError(message(cause));
  };

  const runDraftEdit = async (
    plan: (base: NodeDraft) => NodeDraft | Promise<NodeDraft>,
    options: DraftEditOptions = {},
  ): Promise<NodeDraft | undefined> => {
    if (
      !active.current ||
      nodeDeleted.current ||
      readOnlyRef.current
    ) {
      return undefined;
    }
    setError("");
    setValidationIssues({ errors: [], warnings: [] });
    return controller.enqueueDraftEdit(
      async (base) => plan(base),
      {
        ...options,
        onApplied: (applied, previous) => {
          if (!active.current || nodeDeleted.current) return;
          setDraft(applied);
          options.onApplied?.(applied, previous);
        },
      },
    );
  };

  const queueDraftEdit = (
    plan: (base: NodeDraft) => NodeDraft | Promise<NodeDraft>,
    options: DraftEditOptions = {},
  ) => {
    void runDraftEdit(plan, options).catch(reportDraftEditError);
  };

  const editPrompt = (nextPrompt: string) => {
    const value = controller.effectiveDraft() ?? current.current;
    if (
      !value ||
      value.prompt === nextPrompt ||
      !active.current ||
      nodeDeleted.current ||
      readOnlyRef.current
    ) {
      return;
    }
    const next = { ...value, prompt: nextPrompt };
    setError("");
    setValidationIssues({ errors: [], warnings: [] });
    setDraft(next);
    controller.editDraft(next, false);
  };

  const undo = async () => {
    if (readOnlyRef.current) return;
    setError("");
    try {
      const result = await controller.undoDockEdit();
      if (result.error) setError(result.error);
      else if (result.undone) {
        setValidationIssues({ errors: [], warnings: [] });
      }
    } catch (cause) {
      setError(message(cause));
    }
  };

  const showNotice = (value: string) => {
    setNotice(value);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(""), 2600);
  };

  useEffect(() => {
    const next =
      controllerState.pendingDraft ?? controllerState.confirmedDraft;
    if (next) setDraft(next);
    if (
      controllerState.conflictNotice &&
      controllerState.conflictNotice !== lastConflictNotice.current
    ) {
      lastConflictNotice.current = controllerState.conflictNotice;
      showNotice(controllerState.conflictNotice);
    }
    if (
      handledRefreshEpoch.current !== controllerState.refreshEpoch &&
      controller.canRefresh()
    ) {
      handledRefreshEpoch.current = controllerState.refreshEpoch;
      setValidationIssues({ errors: [], warnings: [] });
      void enqueueRef
        .current(refreshFromServer)
        .catch(() => {});
    }
  }, [
    controller,
    controllerState,
    refreshFromServer,
    setDraft,
  ]);

  useEffect(() => {
    if (providersWereOpen.current && !providersOpen) {
      const frame = requestAnimationFrame(() => {
        if (!suspendedRef.current) {
          dock.current?.focus({ preventScroll: true });
        }
      });
      providersWereOpen.current = providersOpen;
      return () => cancelAnimationFrame(frame);
    }
    providersWereOpen.current = providersOpen;
  }, [providersOpen]);

  useEffect(
    () => () => {
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
    },
    [],
  );

  const model = models.find(
    (value) =>
      value.provider_id === draft?.provider_id &&
      value.id === draft?.model_id,
  );
  const mode = model?.modes.find((value) => value.id === draft?.input_mode);
  const layout = configurationLayout(
    anchor,
    model && mode
      ? footerDesiredWidth(model, mode)
      : footerMinimumWidth,
  );
  useLayoutEffect(() => {
    const previous = previousAnchorBounds.current;
    previousAnchorBounds.current = {
      bottom: anchor.bottom,
      drawerBottom: anchor.drawerBottom,
    };
    const presenceChanged =
      (previous.drawerBottom !== undefined) !==
      (anchor.drawerBottom !== undefined);
    const drawerHeightChanged =
      previous.bottom === anchor.bottom &&
      previous.drawerBottom !== anchor.drawerBottom;
    if (!presenceChanged && !drawerHeightChanged) return;
    setDrawerTransition(true);
    const timer = setTimeout(() => setDrawerTransition(false), 340);
    return () => clearTimeout(timer);
  }, [anchor.bottom, anchor.drawerBottom]);
  const footerParameters =
    model && mode
      ? partitionFooterParametersForViewport(
          model,
          mode,
          window.innerWidth,
          configurationMargin,
        )
      : { inlineParams: [], moreParams: [] };
  const modelDisplay = (() => {
    if (!draft || (!draft.model_id && !draft.provider_id)) {
      return { name: "选择模型", provider: "" };
    }
    if (!draft.provider_available) {
      return {
        name: draft.model_id || "选择模型",
        provider: "服务商不可用",
      };
    }
    if (!model || !draft.model_available) {
      return {
        name: draft.model_id || "选择模型",
        provider: "模型不可用",
      };
    }
    return {
      name: model.label,
      provider: model.provider_name,
    };
  })();
  const roleKinds = mode?.roles ?? {};
  const roles = Object.keys(roleKinds);
  const orderedImageMode = Boolean(draft?.ordered_image_mode);
  const acceptedKinds = useMemo(
    () => new Set<string>(
      Object.values(mode?.roles ?? {}).flat().filter(isMediaKind),
    ),
    [mode],
  );

  const sourceType = (slot: ReferenceSlot) =>
    sources[slot.source_node_id]?.type ??
    node?.node_references.find(
      (reference) => reference.source_node_id === slot.source_node_id,
    )?.source_type;

  const isTextReference = (slot: ReferenceSlot) =>
    slot.kind === "node_reference" && sourceType(slot) === "text";

  const resolveSlotKeys = (references: ReferenceSlot[]) => {
    const claimed = new Set<string>();
    const directIDs = references.map((slot) => {
      const existing = slotKeys.current.bySlot.get(slot);
      if (existing) claimed.add(existing);
      return existing;
    });
    const pending = new Map<string, string[]>();
    for (const entry of slotKeys.current.entries) {
      if (claimed.has(entry.id)) continue;
      const ids = pending.get(entry.identity) ?? [];
      ids.push(entry.id);
      pending.set(entry.identity, ids);
    }
    const entries = references.map((slot, index) => {
      const identity = referenceSlotIdentity(slot);
      const id =
        directIDs[index] ??
        pending.get(identity)?.shift() ??
        `reference-slot-${++slotKeys.current.next}`;
      slotKeys.current.bySlot.set(slot, id);
      return { id, identity, slot, index };
    });
    slotKeys.current.entries = entries.map(({ id, identity }) => ({
      id,
      identity,
    }));
    return entries;
  };

  const syncSlotKeys = (
    applied: NodeDraft,
    entries: SlotKeyEntry[],
  ) => {
    if (applied.references.length !== entries.length) return;
    slotKeys.current.entries = entries.map((entry) => ({
      ...entry,
    }));
    const bind = (references: ReferenceSlot[]) => {
      if (references.length !== entries.length) return;
      references.forEach((reference, index) => {
        slotKeys.current.bySlot.set(reference, entries[index]!.id);
      });
    };
    bind(applied.references);
    const live = controller.effectiveDraft();
    if (live) bind(live.references);
  };

  const keyedDraftReferences = resolveSlotKeys(draft?.references ?? []);
  const textSlots = keyedDraftReferences.filter(({ slot }) =>
    isTextReference(slot),
  );
  const mediaSlots = keyedDraftReferences.filter(
    ({ slot }) => !isTextReference(slot),
  );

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
        candidate.provider_id === targetDraft.provider_id &&
        candidate.id === targetDraft.model_id,
    );
    const mode = model?.modes.find(
      (candidate) => candidate.id === targetDraft.input_mode,
    );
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

  const normalizeDraftReferences = (
    base: NodeDraft,
    references: ReferenceSlot[],
  ) => {
    const { mode: currentMode } = resolveDraftMode(base);
    return currentMode && orderedImageRoles(currentMode).length
      ? normalizeOrderedImageReferences(
          references,
          currentMode,
          slotKind,
        )
      : references;
  };

  const countStoredReferences = (kind: string) =>
    (draft?.references ?? []).filter((slot) => slotKind(slot) === kind).length;

  const countReferences = (kind: string) =>
    countStoredReferences(kind) +
    (controller.reservedKinds()[kind] ?? 0);

  const limitFor = (kind: string) => mode?.limits[kind];

  const atLimit = (kind: string) => {
    const maximum = limitFor(kind);
    return maximum !== undefined && countReferences(kind) >= maximum;
  };

  const limitMessage = (kind: string) =>
    `该输入模式最多支持 ${limitFor(kind)} 个${mediaKindLabel(kind)}参考`;

  const referenceError = (kind: string) => {
    const value = controller.effectiveDraft() ?? current.current;
    if (!value || !model || !mode) return "节点草稿尚未加载";
    const assessment = assessReferenceAddition(
      value,
      mode,
      kind,
      slotKind,
      controller.reservedKinds(),
    );
    return assessment.allowed ? "" : assessment.reason;
  };

  const remainingAcceptedKinds = [...acceptedKinds].filter(
    (kind) => !referenceError(kind),
  );

  const addAsset = async (asset: { id: string; kind: string }) => {
    if (readOnlyRef.current) return;
    const rejection = referenceError(asset.kind);
    if (rejection) throw new Error(rejection);
    await runDraftEdit(
      async (base) => {
        const { model: currentModel, mode: currentMode } =
          resolveDraftMode(base);
        if (!currentModel || !currentMode) {
          throw new Error("节点草稿尚未加载");
        }
        const assessment = assessReferenceAddition(
          base,
          currentMode,
          asset.kind,
          slotKind,
          controller.reservedKinds(),
        );
        if (!assessment.allowed) {
          throw new Error(assessment.reason);
        }
        const slot: ReferenceSlot = {
          kind: "independent_asset",
          source_node_id: "",
          asset_id: asset.id,
          role: assessment.role,
        };
        return {
          ...base,
          references: normalizeDraftReferences(base, [
            ...base.references,
            slot,
          ]),
        };
      },
    );
  };

  const addLibraryItem = async (item: AssetItem) => {
    if (readOnlyRef.current) return;
    if (!isMediaKind(item.kind) || !item.blob_id) {
      throw new Error("该资源库条目不能作为参考素材");
    }
    const rejection = referenceError(item.kind);
    if (rejection) throw new Error(rejection);
    await controller.applyServerDraft(
      async (expectedRevision, baseDraft) => {
        const { model: currentModel, mode: currentMode } =
          resolveDraftMode(baseDraft);
        if (!currentModel || !currentMode) {
          throw new Error("节点草稿尚未加载");
        }
        const assessment = assessReferenceAddition(
          baseDraft,
          currentMode,
          item.kind,
          slotKind,
          controller.reservedKinds(),
        );
        if (!assessment.allowed) throw new Error(assessment.reason);
        return Nodes.addDraftLibraryReference(
          nodeID,
          expectedRevision,
          item.id,
          assessment.role,
        );
      },
    );
    setError("");
  };

  const finishUpload = async (
    token: string,
    uploaded: Asset,
  ) => {
    await controller.commitUploadedAsset(token, uploaded, (base) => {
      const { model: currentModel, mode: currentMode } =
        resolveDraftMode(base);
      if (!currentModel || !currentMode) {
        throw new Error("节点草稿尚未加载");
      }
      const assessment = assessReferenceAddition(
        base,
        currentMode,
        uploaded.kind,
        slotKind,
        controller.reservedKinds(),
      );
      if (!assessment.allowed) throw new Error(assessment.reason);
      const references = [
        ...base.references,
        {
          kind: "independent_asset",
          source_node_id: "",
          asset_id: uploaded.id,
          role: assessment.role,
        },
      ];
      return {
        ...base,
        references: orderedImageRoles(currentMode).length
          ? normalizeOrderedImageReferences(
              references,
              currentMode,
              slotKind,
            )
          : references,
      };
    });
  };

  const addLocalPath = async (path: string) => {
    if (readOnlyRef.current) return;
    const guessedKind = mediaKindFromPath(path);
    const rejection = guessedKind ? referenceError(guessedKind) : "";
    if (rejection) throw new Error(rejection);
    const token = guessedKind ? controller.beginUpload(guessedKind) : undefined;
    let uploaded: Asset | undefined;
    try {
      uploaded = await Assets.importMediaFile(projectID, path);
      if (!token) throw new Error("无法识别媒体类型");
      await finishUpload(token, uploaded);
    } catch (cause) {
      if (token) controller.cancelUpload(token);
      if (uploaded) {
        await Assets.deleteAsset(uploaded.id).catch(() => {});
      }
      throw cause;
    }
  };

  const addBrowserFile = async (file: File) => {
    if (readOnlyRef.current) return;
    const kind = mediaKindFromFile(file);
    if (!kind) {
      setError("无法识别媒体类型");
      return;
    }
    const rejection = referenceError(kind);
    if (rejection) {
      setError(rejection);
      return;
    }
    const token = controller.beginUpload(kind);
    let uploaded: Asset | undefined;
    try {
      uploaded = await uploadBrowserMedia(projectID, file);
      await finishUpload(token, uploaded);
    } catch (cause) {
      controller.cancelUpload(token);
      if (uploaded) {
        await Assets.deleteAsset(uploaded.id).catch(() => {});
      }
      if (active.current && !nodeDeleted.current) {
        setError(message(cause));
      }
    }
  };

  const addLocalPathRef = useRef(addLocalPath);
  addLocalPathRef.current = addLocalPath;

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
          setError(message(cause));
        }
      });
    });
  }, []);

  const queueSlotEdit = ({
    accepts,
    restoreNodeReferences,
    build,
  }: {
    accepts: (base: NodeDraft) => boolean;
    restoreNodeReferences: boolean;
    build: (
      base: NodeDraft,
      baseEntries: ReturnType<typeof resolveSlotKeys>,
      sourceTypes: Record<string, string>,
    ) => { nextEntries: SlotKeyEntry[]; plan: Promise<NodeDraft> } | undefined;
  }) => {
    const value = controller.effectiveDraft() ?? current.current;
    if (!value || !accepts(value)) return;
    const sourceTypes = snapshotSourceTypes();
    let nextEntries: SlotKeyEntry[] | undefined;
    queueDraftEdit(
      (base) => {
        const baseEntries = resolveSlotKeys(base.references);
        const prepared = build(base, baseEntries, sourceTypes);
        if (!prepared) return base;
        nextEntries = prepared.nextEntries;
        return prepared.plan;
      },
      {
        accepts,
        referencesEdited: true,
        restoreNodeReferences,
        onApplied: (applied) => {
          if (nextEntries) syncSlotKeys(applied, nextEntries);
        },
      },
    );
  };

  const changeReferenceRole = (id: string, role: string) =>
    queueSlotEdit({
      accepts: (base) =>
        resolveSlotKeys(base.references).some((entry) => entry.id === id),
      restoreNodeReferences: false,
      build: (base, baseEntries, sourceTypes) => {
        const baseIndex = baseEntries.findIndex((entry) => entry.id === id);
        if (baseIndex < 0) return undefined;
        return {
          nextEntries: baseEntries.map(({ id: entryID, identity }) => ({
            id: entryID,
            identity,
          })),
          plan: Nodes.planNodeDraftEdit(nodeID, {
            operation: "set_reference_role",
            draft: base,
            source_types: sourceTypes,
            slot_index: baseIndex,
            role,
          }),
        };
      },
    });

  const removeReferenceSlot = (id: string) =>
    queueSlotEdit({
      accepts: (base) =>
        resolveSlotKeys(base.references).some((entry) => entry.id === id),
      restoreNodeReferences: false,
      build: (base, baseEntries, sourceTypes) => {
        const baseIndex = baseEntries.findIndex((entry) => entry.id === id);
        if (baseIndex < 0) return undefined;
        return {
          nextEntries: baseEntries
            .filter((_entry, index) => index !== baseIndex)
            .map(({ id: entryID, identity }) => ({
              id: entryID,
              identity,
            })),
          plan: Nodes.planNodeDraftEdit(nodeID, {
            operation: "remove_reference",
            draft: base,
            source_types: sourceTypes,
            slot_index: baseIndex,
          }),
        };
      },
    });

  const removeTextReference = (sourceNodeID: string) =>
    queueSlotEdit({
      accepts: (base) =>
        base.references.some(
          (slot) =>
            slot.kind === "node_reference" &&
            slot.source_node_id === sourceNodeID,
        ),
      restoreNodeReferences: true,
      build: (base, baseEntries, sourceTypes) => {
        const baseIndex = baseEntries.findIndex(
          ({ slot }) =>
            slot.kind === "node_reference" &&
            slot.source_node_id === sourceNodeID,
        );
        if (baseIndex < 0) return undefined;
        return {
          nextEntries: baseEntries
            .filter((_entry, index) => index !== baseIndex)
            .map(({ id, identity }) => ({ id, identity })),
          plan: Nodes.planNodeDraftEdit(nodeID, {
            operation: "remove_reference",
            draft: base,
            source_types: sourceTypes,
            slot_index: baseIndex,
          }),
        };
      },
    });

  const reorder = (fromID: string, toID: string) => {
    if (fromID === toID) return;
    queueSlotEdit({
      accepts: (base) => {
        const entries = resolveSlotKeys(base.references).filter(
          ({ slot }) => !isTextReference(slot),
        );
        return (
          entries.some(({ id }) => id === fromID) &&
          entries.some(({ id }) => id === toID)
        );
      },
      restoreNodeReferences: false,
      build: (base, baseEntries, sourceTypes) => {
        const baseMediaEntries = baseEntries.filter(
          ({ slot }) => !isTextReference(slot),
        );
        const baseFrom = baseMediaEntries.findIndex(
          ({ id }) => id === fromID,
        );
        const baseTo = baseMediaEntries.findIndex(({ id }) => id === toID);
        if (baseFrom < 0 || baseTo < 0) return undefined;
        const positions = baseMediaEntries.map(({ index }) => index);
        const order = arrayMove(positions, baseFrom, baseTo);
        const reorderedEntries = [...baseEntries];
        positions.forEach((position, index) => {
          reorderedEntries[position] = baseEntries[order[index]!]!;
        });
        return {
          nextEntries: reorderedEntries.map(({ id, identity }) => ({
            id,
            identity,
          })),
          plan: Nodes.planNodeDraftEdit(nodeID, {
            operation: "reorder_references",
            draft: base,
            source_types: sourceTypes,
            from_slot_index: baseMediaEntries[baseFrom]!.index,
            to_slot_index: baseMediaEntries[baseTo]!.index,
          }),
        };
      },
    });
  };

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  const changeNodeType = (kind: string) => {
    if (readOnlyRef.current) return;
    if (!node || node.type_locked || node.type === kind) return;
    void enqueue(async () => {
      try {
        await controller.flush();
        const changed = await Nodes.changeNodeType(nodeID, kind);
        if (!active.current || nodeDeleted.current) return;
        setNode(changed);
        setModels([]);
        setDraft(undefined);
        const [available, nextDraft] = await Promise.all([
          Generation.listModels(changed.type),
          Nodes.getNodeDraft(nodeID),
        ]);
        if (!active.current || nodeDeleted.current) return;
        setModels(available);
        controller.reset(nextDraft);
        setDraft(nextDraft);
        setError("");
      } catch (cause) {
        if (!active.current || nodeDeleted.current) return;
        if (closeIfMissingNode(cause)) return;
        setError(message(cause));
      }
    }).catch(() => {});
  };

  const changeModel = (providerID: string, modelID: string) => {
    const value = controller.effectiveDraft() ?? current.current;
    const nextModel = modelsRef.current.find(
      (candidate) =>
        candidate.provider_id === providerID &&
        candidate.id === modelID,
    );
    if (
      !value ||
      !nextModel ||
      !active.current ||
      nodeDeleted.current ||
      readOnlyRef.current
    ) {
      return;
    }
    const sourceTypes = snapshotSourceTypes();
    void runDraftEdit(
      (base) =>
        Nodes.planNodeDraftEdit(nodeID, {
          operation: "switch_model",
          draft: base,
          source_types: sourceTypes,
          provider_id: providerID,
          model_id: modelID,
        }),
      { restoreNodeReferences: false },
    ).catch(reportDraftEditError);
  };

  const changeInputMode = (nextModeID: string) => {
    const value = controller.effectiveDraft() ?? current.current;
    const currentModel = value
      ? resolveDraftMode(value).model
      : undefined;
    if (
      !value ||
      !currentModel ||
      !active.current ||
      nodeDeleted.current ||
      readOnlyRef.current
    ) {
      return;
    }
    const expectedProviderID = value.provider_id;
    const expectedModelID = value.model_id;
    const sourceTypes = snapshotSourceTypes();
    void runDraftEdit(
      (base) =>
        Nodes.planNodeDraftEdit(nodeID, {
          operation: "switch_input_mode",
          draft: base,
          source_types: sourceTypes,
          target_mode_id: nextModeID,
        }),
      {
        accepts: (base) =>
          matchesDraftModel(base, expectedProviderID, expectedModelID),
        rebase: (planned, latest) => {
          const cloned = cloneDraft(planned);
          return {
            ...cloneDraft(latest),
            provider_name: cloned.provider_name,
            provider_available: cloned.provider_available,
            model_available: cloned.model_available,
            ordered_image_mode: Boolean(
              cloned.ordered_image_mode,
            ),
            input_mode: cloned.input_mode,
            references: cloned.references,
            errors: cloned.errors,
            warnings: cloned.warnings,
          };
        },
        referencesEdited: (previous, next) =>
          referencesDiffer(previous.references, next.references),
        restoreNodeReferences: false,
      },
    ).catch(reportDraftEditError);
  };

  const changeParameter = (key: string, value: string) => {
    const currentDraft =
      controller.effectiveDraft() ?? current.current;
    if (!currentDraft) return;
    queueDraftEdit(
      (base) => ({
        ...base,
        params: { ...base.params, [key]: value },
      }),
      {
        accepts: (base) =>
          matchesDraftModel(
            base,
            currentDraft.provider_id,
            currentDraft.model_id,
          ),
      },
    );
  };

  const generate = async () => {
    if (submittingRef.current || activeTask) return;
    submittingRef.current = true;
    readOnlyRef.current = true;
    setSubmitting(true);
    setError("");
    setValidationIssues({ errors: [], warnings: [] });
    try {
      try {
        await controller.flush();
      } catch (cause) {
        setError(
          controller.snapshot.failedSave
            ? "草稿保存失败，无法生成"
            : message(cause),
        );
        return;
      }
      const value = controller.effectiveDraft() ?? current.current;
      const resolved = value ? resolveDraftMode(value) : undefined;
      const resolvedModel = resolved?.model;
      const resolvedMode = resolved?.mode;
      if (!value || !resolvedModel || !resolvedMode) {
        setValidationIssues({
          errors: ["请选择可用的服务商与模型"],
          warnings: [],
        });
        return;
      }
      const effectiveAssetID = (slot: ReferenceSlot) => {
        if (slot.kind === "independent_asset") return slot.asset_id;
        const reference = node?.node_references.find(
          (candidate) =>
            candidate.source_node_id === slot.source_node_id,
        );
        return (
          sources[slot.source_node_id]?.current_asset_id ||
          reference?.current_asset_id ||
          slot.asset_id
        );
      };
      const result = await Generation.validateDraft({
        provider_id: resolvedModel.provider_id,
        model_id: resolvedModel.id,
        node_kind: node?.type ?? "",
        input_mode: resolvedMode.id,
        prompt: value.prompt,
        params: value.params,
        inputs: value.references.map((slot) => ({
          kind: slotKind(slot),
          role: slot.role,
          empty: !effectiveAssetID(slot),
        })),
        for_submit: true,
      });
      setValidationIssues({
        errors: result.errors.map((issue) => issue.message),
        warnings: result.warnings.map((issue) => issue.message),
      });
      if (!result.valid) return;
      await Nodes.submitNodeTask(nodeID);
    } catch (cause) {
      if (closeIfMissingNode(cause)) return;
      setError(translateSubmitError(cause));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const dragStart = (event: DragStartEvent) => {
    if (readOnly) return;
    setActiveSlot(String(event.active.id));
  };
  const dragEnd = (event: DragEndEvent) => {
    setActiveSlot(null);
    if (!readOnly && event.over) {
      reorder(String(event.active.id), String(event.over.id));
    }
  };

  const activeSlotValue =
    activeSlot === null
      ? undefined
      : keyedDraftReferences.find(({ id }) => id === activeSlot)?.slot;
  const imageSlots = mediaSlots.filter(({ slot }) => slotKind(slot) === "image");
  const quotaEntries = quotaKinds.flatMap((kind) => {
    const maximum = mode?.limits[kind] ?? 0;
    if (maximum <= 0) return [];
    const used = countReferences(kind);
    return [{ kind, used, maximum }];
  });
  const taskActions = activeTask ? taskAllowedActions(activeTask) : [];
  const failureMessage = activeTask
    ? ""
    : taskFailureMessage(failureTask);
  const noticeText = notice || controllerState.applyNotice;

  return (
    <aside
      ref={dock}
      className="node-configuration nodrag nowheel"
      role="dialog"
      aria-label="生成配置"
      aria-hidden={suspended}
      inert={suspended}
      data-testid="node-configuration-dock"
      data-node-id={nodeID}
      data-draft-pending={controllerState.pendingCount}
      data-draft-planning={controllerState.planning}
      data-draft-saving={controllerState.saving}
      data-draft-failed={Boolean(controllerState.failedSave)}
      data-save-attempts={controllerState.saveAttempts}
      data-last-expected-revision={
        controllerState.lastExpectedRevision
      }
      data-read-only={readOnly ? "true" : "false"}
      data-placement={layout.placement}
      data-suspended={suspended}
      data-drawer-transition={drawerTransition ? "true" : "false"}
      tabIndex={-1}
      style={{
        left: layout.left,
        top: layout.top,
        bottom: layout.bottom,
        width: layout.width,
        maxHeight: layout.maxHeight,
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
      onDragOver={(event) => {
        if (hasDraggedFiles(event.dataTransfer)) {
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = readOnly ? "none" : "copy";
          return;
        }
        if (!readOnly) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onDrop={(event) => {
        if (hasDraggedFiles(event.dataTransfer)) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (!readOnly) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onPaste={(event: ReactClipboardEvent<HTMLElement>) => {
        if (readOnly) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (
          isTextEntryTarget(event.target) ||
          hasBlockingOverlay(event.target)
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        const file = mediaFileFrom(event.clipboardData);
        if (file) {
          if (!claimDomFileDrop(undefined, [file.name])) {
            return;
          }
          void addBrowserFile(file);
          return;
        }
        void (async () => {
          const path = firstMediaPath(
            await MediaFiles.readClipboardMedia(),
          );
          if (path) await addLocalPath(path);
        })().catch((cause) => {
          if (active.current && !nodeDeleted.current) {
            setError(message(cause));
          }
        });
      }}
      onKeyDown={(event) => {
        if (shouldIsolateOverlayUndo(event.nativeEvent)) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (
          hasBlockingOverlay(event.target) ||
          !(
            event.target instanceof Element &&
            dock.current?.contains(event.target)
          )
        ) {
          return;
        }
        if (suspended) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        const textEntry = isTextEntryTarget(event.target);
        if (isUndoShortcut(event.nativeEvent)) {
          if (textEntry) return;
          event.preventDefault();
          event.stopPropagation();
          if (!readOnly) void undo();
          return;
        }
        if (event.key === "Escape") {
          if (event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          if (pickerOpen) setPickerOpen(false);
          else if (modelPopoverOpen) setModelPopoverOpen(false);
          else if (providersOpen) setProvidersOpen(false);
          else closeCanvasLayerRef.current();
          return;
        }
        if (
          !textEntry &&
          (event.key === "Delete" || event.key === "Backspace")
        ) {
          event.stopPropagation();
        }
      }}
    >
      {activeTask ? (
        <div
          className="configuration-task-bar"
          data-testid="configuration-task-bar"
          data-task-status={activeTask.status}
          aria-live="polite"
        >
          <span className="configuration-task-status">
            {activeTask.status === "uncertain" ? (
              <CircleAlert size={13} />
            ) : (
              <LoaderCircle className="spin" size={13} />
            )}
            <span>{taskStatusLabel(activeTask)}</span>
            {activeTask.status === "uncertain" &&
            activeTask.error_message ? (
              <span
                className="configuration-task-reason"
                title={activeTask.error_message}
              >
                {activeTask.error_message}
              </span>
            ) : null}
          </span>
          {taskActions.length ? (
            <span className="configuration-task-actions">
              {taskActions.map((action) => {
                const pending = pendingTaskAction === action;
                return (
                  <button
                    key={action}
                    type="button"
                    data-testid={`dock-task-action-${action}`}
                    disabled={
                      pendingTaskAction !== undefined || !onTaskAction
                    }
                    onClick={() => {
                      void onTaskAction?.(action, activeTask.id);
                    }}
                  >
                    {pending ? (
                      <LoaderCircle className="spin" size={11} />
                    ) : null}
                    <span>{TASK_ACTION_LABELS[action]}</span>
                  </button>
                );
              })}
            </span>
          ) : null}
        </div>
      ) : null}

      <div className="configuration-mode-row">
        <div
          className="configuration-mode-tabs"
          role="group"
          aria-label="输入模式"
        >
          {model?.modes.map((value) => (
            <button
              key={value.id}
              className={value.id === draft?.input_mode ? "is-active" : ""}
              type="button"
              aria-pressed={value.id === draft?.input_mode}
              disabled={readOnly}
              onClick={() => {
                if (!draft) return;
                changeInputMode(value.id);
              }}
            >
              {value.label}
            </button>
          ))}
        </div>
        {quotaEntries.length ? (
          <div className="configuration-quota" aria-label="参考素材配额">
            {quotaEntries.map((entry) => {
              const Icon = quotaIcons[entry.kind];
              return (
                <span
                  key={entry.kind}
                  className="quota-chip"
                  aria-label={`${quotaLabels[entry.kind]} ${entry.used}/${entry.maximum}`}
                >
                  <Icon size={12} aria-hidden="true" />
                  <span>
                    {entry.used}/{entry.maximum}
                  </span>
                </span>
              );
            })}
          </div>
        ) : null}
      </div>

      <div
        className={`configuration-slots${dropHover ? " is-drop-hover" : ""}`}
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
          if (
            event.currentTarget.contains(
              event.relatedTarget as globalThis.Node | null,
            )
          ) {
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
              setError(message(cause));
            }
          });
        }}
      >
        <button
          className="reference-slot-add"
          type="button"
          aria-label="添加参考素材"
          title="添加参考素材"
          disabled={readOnly}
          onClick={() => {
            if (acceptedKinds.size > 0 && remainingAcceptedKinds.length === 0) {
              const blockedKind = [...acceptedKinds][0];
              if (blockedKind) setError(limitMessage(blockedKind));
              return;
            }
            setPickerOpen(true);
          }}
        >
          <Plus size={17} />
        </button>
        {mediaSlots.length ? (
          <span className="slot-divider" aria-hidden="true" />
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
                imageOrdinal={
                  imageSlots.findIndex(
                    ({ id: candidateID }) => candidateID === id,
                  ) + 1
                }
                imageSlotCount={imageSlots.length}
                roles={roles}
                roleKinds={roleKinds}
                orderedImageMode={orderedImageMode}
                onRoleChange={(role) =>
                  changeReferenceRole(id, role)
                }
                onRemove={() => removeReferenceSlot(id)}
              />
            ))}
          </SortableContext>
          {createPortal(
            <DragOverlay style={{ zIndex: 95 }} dropAnimation={null}>
              {activeSlotValue ? (
                <div className="reference-slot-drag-overlay">
                  <MediaAssetVisual
                    kind={slotKind(activeSlotValue)}
                    media={activeSlotValue.media}
                    name={activeSlotValue.media?.name}
                    mode={
                      slotKind(activeSlotValue) === "image"
                        ? "thumbnail"
                        : "icon"
                    }
                  />
                </div>
              ) : null}
            </DragOverlay>,
            document.body,
          )}
        </DndContext>
      </div>

      <div className="configuration-prompt-well">
        {textSlots.length ? (
          <div className="configuration-text-references">
            {textSlots.map(({ slot, id }) => (
              <span
                key={id}
                className="configuration-text-pill"
              >
                <b aria-hidden="true">T</b>
                <span>{summary(sources[slot.source_node_id]?.text_body)}</span>
                <button
                  type="button"
                  aria-label="断开文本引用"
                  title="断开文本引用"
                  disabled={readOnly}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={() => removeTextReference(slot.source_node_id)}
                >
                  <XIcon size={11} />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        <PromptEditor
          nodeID={nodeID}
          resetKey={`${nodeID}:${controllerState.undoEpoch}:${controllerState.promptEpoch}`}
          value={draft?.prompt ?? ""}
          readOnly={readOnly}
          disabled={!draft}
          onChange={editPrompt}
        />
      </div>

      {noticeText ? (
        <div
          className="configuration-notice"
          role="status"
          data-testid="configuration-notice"
        >
          <span>{noticeText}</span>
          <button
            className="configuration-notice-close"
            type="button"
            data-testid="configuration-notice-close"
            aria-label="关闭提示"
            onClick={() => {
              if (noticeTimer.current) {
                clearTimeout(noticeTimer.current);
                noticeTimer.current = undefined;
              }
              setNotice("");
              controller.clearApplyNotice();
            }}
          >
            <XIcon size={10} />
          </button>
        </div>
      ) : null}

      {draft?.warnings?.length ||
      draft?.errors?.length ||
      validationIssues.errors.length ||
      validationIssues.warnings.length ||
      error ||
      failureMessage ||
      controllerState.failedSave ? (
        <div
          className="configuration-feedback"
          data-testid="configuration-feedback"
          role={
            error || failureMessage || controllerState.failedSave
              ? "alert"
              : "status"
          }
        >
          {failureMessage ? (
            <p data-testid="configuration-task-failure">
              {failureMessage}
            </p>
          ) : null}
          {error ? <p>{error}</p> : null}
          {controllerState.failedSave ? (
            <p>{controllerState.failedSave.error}</p>
          ) : null}
          {draft?.errors?.map((issue) => (
            <p key={issue}>{issue}</p>
          ))}
          {validationIssues.errors.map((issue) => (
            <p key={issue}>{issue}</p>
          ))}
          {draft?.warnings?.map((warning) => (
            <p key={warning}>{warning}</p>
          ))}
          {validationIssues.warnings.map((warning) => (
            <p key={warning}>{warning}</p>
          ))}
        </div>
      ) : null}

        <div className="configuration-footer">
        {(() => {
          const nodeTypeItems = node?.type_locked
            ? nodeTypes.filter((item) => item.value === node.type)
            : nodeTypes;
          return (
        <ConfigurationSelect
          suspended={suspended}
          items={nodeTypeItems}
          value={node?.type ?? ""}
          disabled={!node || readOnly}
          onValueChange={(value) => {
            if (typeof value === "string") changeNodeType(value);
          }}
        >
          <SelectTrigger
            className="configuration-select configuration-node-type"
            aria-label="节点类型"
            title={node?.type_locked ? "节点类型已锁定" : "节点类型"}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent finalFocus={!suspended}>
            {nodeTypeItems.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectContent>
        </ConfigurationSelect>
          );
        })()}

        <Popover
          open={modelPopoverOpen}
          onOpenChange={setModelPopoverOpen}
        >
          <PopoverTrigger
            className="configuration-model-trigger"
            data-testid="configuration-model-trigger"
            aria-label="模型"
            type="button"
            disabled={readOnly}
          >
            <span className="configuration-model-name">
              {modelDisplay.name}
            </span>
            {modelDisplay.provider ? (
              <>
                <span
                  className="configuration-model-separator"
                  aria-hidden="true"
                >
                  ·
                </span>
                <span className="configuration-model-provider">
                  {modelDisplay.provider}
                </span>
              </>
            ) : null}
            <ChevronDown
              className="configuration-model-chevron"
              size={12}
              aria-hidden="true"
            />
          </PopoverTrigger>
          <PopoverContent
            className="configuration-model-popover"
            data-testid="configuration-model-popover"
            align="start"
            sideOffset={8}
          >
            <header className="configuration-model-popover-header">
              <span>选择模型</span>
              <button
                data-testid="config-manage-providers"
                type="button"
                onClick={() => {
                  setModelPopoverOpen(false);
                  setProvidersOpen(true);
                }}
              >
                <Server size={12} />
                管理服务商
              </button>
            </header>
            {models.length ? (
              <div className="configuration-model-options">
                {models.map((candidate) => (
                  <button
                    key={modelKey(candidate)}
                    className={`configuration-model-option${
                      candidate.provider_id === draft?.provider_id &&
                      candidate.id === draft?.model_id
                        ? " is-active"
                        : ""
                    }`}
                    type="button"
                    role="option"
                    data-provider-id={candidate.provider_id}
                    data-model-id={candidate.id}
                    aria-selected={
                      candidate.provider_id === draft?.provider_id &&
                      candidate.id === draft?.model_id
                    }
                    onClick={() => {
                      changeModel(candidate.provider_id, candidate.id);
                      setModelPopoverOpen(false);
                    }}
                  >
                    <span className="configuration-model-option-name">
                      {candidate.label}
                    </span>
                    <span className="configuration-model-option-provider">
                      · {candidate.provider_name}
                    </span>
                  </button>
                ))}
              </div>
            ) : (
              <p className="configuration-model-empty">
                还没有可用的模型
              </p>
            )}
          </PopoverContent>
        </Popover>

        {footerParameters.inlineParams.map((parameter) => (
          <ParameterControl
            key={`${draft?.provider_id ?? ""}:${
              draft?.model_id ?? ""
            }:${parameter.key}`}
            parameter={parameter}
            value={
              draft?.params[parameter.key] ?? parameter.default
            }
            constraints={model?.constraints ?? []}
            params={draft?.params ?? {}}
            providerID={draft?.provider_id ?? ""}
            modelID={draft?.model_id ?? ""}
            suspended={suspended}
            readOnly={readOnly}
            onChange={(value) => changeParameter(parameter.key, value)}
          />
        ))}

        {footerParameters.moreParams.length ? (
          <Popover>
            <PopoverTrigger
              className="configuration-more-trigger"
              data-testid="configuration-more-trigger"
              type="button"
              aria-label="更多参数"
              title="更多参数"
              disabled={readOnly}
            >
              <Ellipsis size={15} />
            </PopoverTrigger>
            <PopoverContent
              className="configuration-more-popover"
              data-testid="configuration-more-popover"
              align="end"
              sideOffset={8}
            >
              <header>
                <span>更多参数</span>
              </header>
              <div className="configuration-more-list">
                {footerParameters.moreParams.map((parameter) => (
                  <div
                    key={parameter.key}
                    className="configuration-more-row"
                    data-parameter-key={parameter.key}
                  >
                    <span className="configuration-more-label">
                      {parameter.label}
                    </span>
                    <ParameterControl
                      key={`${draft?.provider_id ?? ""}:${
                        draft?.model_id ?? ""
                      }:${parameter.key}`}
                      parameter={parameter}
                      value={
                        draft?.params[parameter.key] ?? parameter.default
                      }
                      constraints={model?.constraints ?? []}
                      params={draft?.params ?? {}}
                      providerID={draft?.provider_id ?? ""}
                      modelID={draft?.model_id ?? ""}
                      suspended={suspended}
                      readOnly={readOnly}
                      compact
                      onChange={(value) =>
                        changeParameter(parameter.key, value)
                      }
                    />
                  </div>
                ))}
              </div>
            </PopoverContent>
          </Popover>
        ) : null}

        <button
          className="configuration-generate"
          type="button"
          aria-label="生成"
          title="生成"
          disabled={readOnly || !draft}
          onClick={() => void generate()}
        >
          {submitting ? (
            <LoaderCircle className="spin" size={15} aria-hidden="true" />
          ) : (
            <ArrowUp size={16} aria-hidden="true" />
          )}
        </button>
      </div>

      <ProviderManagerDialog
        open={providersOpen}
        onOpenChange={setProvidersOpen}
      />
      <ReferencePicker
        open={pickerOpen}
        suspended={suspended}
        projectID={projectID}
        acceptedKinds={acceptedKinds}
        kindError={referenceError}
        onOpenChange={setPickerOpen}
        onChoose={addAsset}
        onChooseLibraryItem={addLibraryItem}
        onChoosePath={addLocalPath}
      />
    </aside>
  );
}

function ParameterControl({
  parameter,
  value,
  constraints,
  params,
  providerID,
  modelID,
  suspended,
  readOnly,
  compact = false,
  onChange,
}: {
  parameter: Parameter;
  value: string;
  constraints: ParameterConstraint[];
  params: Record<string, string>;
  providerID: string;
  modelID: string;
  suspended: boolean;
  readOnly: boolean;
  compact?: boolean;
  onChange: (value: string) => void;
}) {
  const constraint = constraints.find(
    (candidate) =>
      candidate.target_param === parameter.key &&
      candidate.when_values.includes(
        params[candidate.when_param] ?? "",
      ),
  );
  const constrainedOptions =
    constraint && constraint.allowed_values.length
      ? parameter.options.filter((option) =>
          constraint.allowed_values.includes(option.value),
        )
      : parameter.options;
  const options = constrainedOptions.map((option) => ({
    ...option,
    label: parameterOptionLabel(parameter, option),
  }));
  const disabled = Boolean(constraint?.disabled) || readOnly;

  if (parameter.kind === "dynamic_option") {
    return (
      <DynamicOptionControl
        parameter={parameter}
        value={value}
        providerID={providerID}
        modelID={modelID}
        suspended={suspended}
        readOnly={readOnly}
        compact={compact}
        onChange={onChange}
      />
    );
  }

  if (parameter.kind === "toggle") {
    const selected =
      options.find((option) => option.value === value) ??
      parameter.options.find((option) => option.value === value) ??
      options[0] ??
      parameter.options[0];
    const next = options.find((option) => option.value !== value);
    return (
      <button
        className={`configuration-toggle${compact ? " is-compact" : ""}${
          constraint ? " is-constrained" : ""
        }`}
        type="button"
        aria-label={parameter.label}
        aria-pressed={value === "true"}
        title={constraint?.message || parameter.label}
        disabled={disabled || !next}
        onClick={() => {
          if (next) onChange(next.value);
        }}
      >
        <span>
          {compact
            ? selected?.label ?? value
            : `${parameter.label} · ${selected?.label ?? value}`}
        </span>
        {constraint ? <CircleAlert size={11} /> : null}
      </button>
    );
  }

  const selectedValue = value || parameter.default;
  const selectedInOptions = options.some(
    (option) => option.value === selectedValue,
  );
  const savedOption = parameter.options.find(
    (option) => option.value === selectedValue,
  );
  const renderedOptions =
    !selectedInOptions && selectedValue
      ? [
          ...options,
          {
            value: selectedValue,
            label: parameterOptionLabel(
              parameter,
              savedOption ?? {
                value: selectedValue,
                label: selectedValue,
              },
            ),
          },
        ]
      : options;
  return (
    <ConfigurationSelect
      suspended={suspended}
      items={renderedOptions.map((option) => ({
        value: option.value,
        label: option.label,
      }))}
      value={selectedValue}
      disabled={disabled || !renderedOptions.length}
      onValueChange={(nextValue) => {
        if (typeof nextValue === "string") onChange(nextValue);
      }}
    >
      <SelectTrigger
        className={`configuration-select configuration-parameter${
          compact ? " is-compact" : ""
        }${constraint ? " is-constrained" : ""}`}
        aria-label={parameter.label}
        title={constraint?.message || parameter.label}
      >
        <SelectValue />
        {constraint ? <CircleAlert size={11} /> : null}
      </SelectTrigger>
      <SelectContent finalFocus={!suspended}>
        {renderedOptions.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </ConfigurationSelect>
  );
}

function parameterOptionLabel(
  parameter: Parameter,
  option: ParameterOption,
) {
  if (
    parameter.key === "duration" &&
    /^\d+$/.test(option.value) &&
    !option.label.includes("秒")
  ) {
    return `${option.label} 秒`;
  }
  return option.label;
}

function DynamicOptionControl({
  parameter,
  value,
  providerID,
  modelID,
  suspended,
  readOnly,
  compact,
  onChange,
}: {
  parameter: Parameter;
  value: string;
  providerID: string;
  modelID: string;
  suspended: boolean;
  readOnly: boolean;
  compact: boolean;
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<ParameterOption[]>(
    parameter.options,
  );
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [refreshError, setRefreshError] = useState("");
  const [error, setError] = useState("");
  const request = useRef(0);

  const load = useCallback(
    async (refresh: boolean) => {
      if (!providerID) {
        setError("请先选择服务商");
        return;
      }
      const serial = ++request.current;
      setLoading(true);
      setError("");
      setRefreshError("");
      try {
        const result = await Generation.listOptions(
          providerID,
          parameter.key,
          refresh,
        );
        if (serial !== request.current) return;
        if (result.options.length) setOptions(result.options);
        setRefreshError(result.refresh_error ?? "");
      } catch (cause) {
        if (serial !== request.current) return;
        setError(message(cause));
      } finally {
        if (serial === request.current) setLoading(false);
      }
    },
    [parameter.key, providerID],
  );

  useEffect(() => {
    setOptions(parameter.options);
    setSearch("");
    void load(false);
    return () => {
      request.current += 1;
    };
  }, [load, modelID, parameter.options]);

  useLayoutEffect(() => {
    if (suspended || readOnly) setOpen(false);
  }, [readOnly, suspended]);

  const selected = options.find((option) => option.value === value);
  const filtered = options.filter((option) =>
    `${option.label} ${option.value}`
      .toLocaleLowerCase()
      .includes(search.trim().toLocaleLowerCase()),
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        className={`configuration-dynamic-trigger${
          compact ? " is-compact" : ""
        }`}
        data-testid={`configuration-dynamic-${parameter.key}`}
        type="button"
        aria-label={parameter.label}
        title={parameter.label}
        disabled={readOnly}
      >
        <span data-dynamic-value={value}>
          {selected?.label ?? value ?? parameter.label}
        </span>
        <ChevronDown size={11} />
      </PopoverTrigger>
      <PopoverContent
        className="configuration-dynamic-popover"
        data-testid="dynamic-option-popover"
        align="start"
        sideOffset={8}
      >
        <div className="configuration-dynamic-search">
          <Search size={12} />
          <input
            aria-label={
              parameter.key === "voice_id"
                ? "搜索音色"
                : `搜索${parameter.label}`
            }
            value={search}
            placeholder="搜索"
            disabled={readOnly}
            onChange={(event) => setSearch(event.target.value)}
          />
          <button
            data-testid="refresh-options-button"
            type="button"
            aria-label={`刷新${parameter.label}`}
            title="刷新"
            disabled={loading || readOnly}
            onClick={() => void load(true)}
          >
            <RefreshCw
              className={loading ? "spin" : ""}
              size={12}
            />
          </button>
        </div>
        <div className="configuration-dynamic-options" role="listbox">
          {filtered.map((option) => (
            <button
              key={option.value}
              type="button"
              role="option"
              aria-selected={option.value === value}
              className={option.value === value ? "is-active" : ""}
              disabled={readOnly}
              onClick={() => {
                onChange(option.value);
                setOpen(false);
              }}
            >
              <span>{option.label}</span>
              <small>{option.value}</small>
            </button>
          ))}
          {!filtered.length && !loading ? (
            <p>没有匹配的选项</p>
          ) : null}
        </div>
        {error ? <p className="configuration-option-error">{error}</p> : null}
        {refreshError ? (
          <p className="configuration-option-note">
            刷新失败，已使用缓存音色
          </p>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

function ConfigurationSelect({
  suspended,
  open,
  onOpenChange,
  children,
  ...props
}: SelectRootProps<string> & { suspended: boolean }) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);

  useLayoutEffect(() => {
    if (suspended) setUncontrolledOpen(false);
  }, [suspended]);

  return (
    <Select
      {...props}
      open={suspended ? false : (open ?? uncontrolledOpen)}
      onOpenChange={(nextOpen, details) => {
        if (suspended) {
          setUncontrolledOpen(false);
          return;
        }
        if (open === undefined) setUncontrolledOpen(nextOpen);
        onOpenChange?.(nextOpen, details);
      }}
    >
      {children}
    </Select>
  );
}

function SortableReferenceSlot({
  id,
  number,
  slot,
  kind,
  suspended,
  readOnly,
  imageOrdinal,
  imageSlotCount,
  roles,
  roleKinds,
  orderedImageMode,
  onRoleChange,
  onRemove,
}: {
  id: string;
  number: number;
  slot: ReferenceSlot;
  kind: string;
  suspended: boolean;
  readOnly: boolean;
  imageOrdinal: number;
  imageSlotCount: number;
  roles: string[];
  roleKinds: Record<string, string[]>;
  orderedImageMode: boolean;
  onRoleChange: (role: string) => void;
  onRemove: () => void;
}) {
  const sortable = useSortable({ id, disabled: readOnly });
  const compatibleRoles = roles.filter(
    (role) => role === slot.role || roleKinds[role]?.includes(kind),
  );
  const chooseRole = !orderedImageMode && compatibleRoles.length > 1;
  const showImageOrdinal =
    !chooseRole && kind === "image" && imageSlotCount > 1;
  const dedicatedImageRole =
    orderedImageMode &&
    kind === "image" &&
    (slot.role === "first_frame" || slot.role === "last_frame");
  return (
    <article
      ref={sortable.setNodeRef}
      className={`reference-slot${sortable.isDragging ? " is-dragging" : ""}${
        readOnly ? " is-readonly" : ""
      }`}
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
      <div className="reference-slot-visual">
        <MediaAssetVisual
          kind={kind}
          media={slot.media}
          name={slot.media?.name}
          mode={kind === "image" ? "thumbnail" : "icon"}
        />
      </div>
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
            className="reference-slot-role"
            data-testid={`reference-slot-${number}-role`}
            aria-label={`参考素材 ${number} 用途`}
            onPointerDown={(event) => event.stopPropagation()}
          >
            <SelectValue>
              {(value) => roleLabel(String(value ?? ""))}
            </SelectValue>
          </SelectTrigger>
          <SelectContent finalFocus={!suspended}>
            {compatibleRoles.map((role) => (
              <SelectItem key={role} value={role}>
                {roleLabel(role)}
              </SelectItem>
            ))}
          </SelectContent>
        </ConfigurationSelect>
      ) : null}
      {dedicatedImageRole || showImageOrdinal ? (
        <span className="reference-slot-role-label">
          {dedicatedImageRole ? roleLabel(slot.role) : `图${imageOrdinal}`}
        </span>
      ) : null}
      <button
        className="reference-slot-remove"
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

function summary(value?: string) {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "文本节点";
  return text.length > 24 ? `${text.slice(0, 24)}…` : text;
}

function referenceSlotIdentity(slot: ReferenceSlot) {
  return JSON.stringify([
    slot.kind,
    slot.source_node_id,
    slot.asset_id,
  ]);
}

function configurationLayout(
  anchor: SelectedNodeAnchor,
  minDesiredWidth = footerMinimumWidth,
): {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
  placement: "above" | "below" | "viewport";
} {
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const width = Math.min(
    footerMaxWidth(viewportWidth, configurationMargin),
    Math.max(footerMinimumWidth, minDesiredWidth),
  );
  const halfWidth = width / 2;
  const maximumLeft = Math.max(
    configurationMargin + halfWidth,
    viewportWidth - configurationMargin - halfWidth,
  );
  const left = Math.min(
    Math.max(anchor.centerX, configurationMargin + halfWidth),
    maximumLeft,
  );
  const effectiveBottom = Math.max(
    anchor.bottom,
    anchor.drawerBottom ?? anchor.bottom,
  );
  const availableBelow =
    viewportHeight -
    effectiveBottom -
    configurationGap -
    configurationMargin;
  const availableAbove =
    anchor.y - configurationGap - configurationMargin;
  let placement: "above" | "below" | "viewport" = "below";
  if (availableBelow < configurationMinimumHeight) {
    placement = availableAbove > availableBelow ? "above" : "below";
  }
  if (availableBelow < 1 && availableAbove < 1) {
    placement = "viewport";
  }
  if (placement === "viewport") {
    return {
      left,
      top: configurationMargin,
      width,
      maxHeight: Math.max(1, viewportHeight - configurationMargin * 2),
      placement,
    };
  }
  if (placement === "above") {
    const maximumBottom = Math.max(
      configurationMargin,
      viewportHeight - configurationMargin - 1,
    );
    const bottom = Math.min(
      Math.max(configurationMargin, viewportHeight - anchor.y + configurationGap),
      maximumBottom,
    );
    return {
      left,
      bottom,
      width,
      maxHeight: Math.max(1, viewportHeight - configurationMargin - bottom),
      placement,
    };
  }
  const maximumTop = Math.max(
    configurationMargin,
    viewportHeight - configurationMargin - 1,
  );
  const top = Math.min(
    Math.max(configurationMargin, effectiveBottom + configurationGap),
    maximumTop,
  );
  return {
    left,
    top,
    width,
    maxHeight: Math.max(1, viewportHeight - configurationMargin - top),
    placement,
  };
}

function modelKey(model: ModelCapabilities) {
  return `${model.provider_id}\u0000${model.id}`;
}

function matchesDraftModel(
  draft: NodeDraft,
  providerID: string,
  modelID: string,
) {
  return draft.provider_id === providerID && draft.model_id === modelID;
}

function message(error: unknown) {
  if (!(error instanceof Error)) return "生成配置操作失败";
  return error.message
    .trim()
    .replace(/^node:\s*/, "")
    .replace(/:\s*generation:.*$/, "");
}
