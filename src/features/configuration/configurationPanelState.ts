import type { FooterParameterPartition } from "@/features/configuration/draftHelpers";
import type { DraftControllerSnapshot, NodeDraftController } from "./nodeDraftController";
import type { ProviderManagerHandle } from "@/features/providers/ProviderManagerContext";
import type { InputMode, ModelCapabilities, Node, NodeDraft, TaskSummary } from "@/mygo";
import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { type PromptEditorHandle } from "./PromptEditor";
import { useProviderManager } from "@/features/providers/ProviderManagerContext";
import {
  footerDockWidth,
  matchesDraftModel,
  partitionFooterParametersForViewport,
} from "./draftHelpers";
import { isMissingNode } from "@/lib/errorMessages";
import { getCachedModels } from "./configurationOptions";
import { DraftReferenceSlotTracker } from "./draftReferenceSlots";
import { type SelectedNodeAnchor } from "./NodeConfiguration";

export interface ValidationIssues {
  draftKey: string;
  errors: string[];
  warnings: string[];
}

export const EMPTY_VALIDATION_ISSUES: ValidationIssues = { draftKey: "", errors: [], warnings: [] };

export function validationDraftKey(
  nodeID: string,
  controllerState: DraftControllerSnapshot,
  sources: Record<string, Node>,
): string {
  const sourceSummary = Object.values(sources)
    .map(
      (source) =>
        `${source.id}:${source.current_asset_id}:${source.type}:${source.text_body.trim().length}`,
    )
    .sort()
    .join("|");
  return [
    nodeID,
    controllerState.localEditSeq,
    controllerState.confirmedDraft?.revision ?? 0,
    controllerState.refreshEpoch,
    sourceSummary,
  ].join("\u0000");
}

const configurationGap = 12;
const configurationMargin = 16;
const configurationMinimumHeight = 220;

export interface ConfigurationDockLayout {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
  placement: "above" | "below" | "viewport";
}

function configurationLayout(anchor: SelectedNodeAnchor): ConfigurationDockLayout {
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const width = footerDockWidth(viewportWidth, configurationMargin);
  const halfWidth = width / 2;
  const maximumLeft = Math.max(
    configurationMargin + halfWidth,
    viewportWidth - configurationMargin - halfWidth,
  );
  const left = Math.min(Math.max(anchor.centerX, configurationMargin + halfWidth), maximumLeft);
  const effectiveBottom = Math.max(anchor.bottom, anchor.drawerBottom ?? anchor.bottom);
  const availableBelow = viewportHeight - effectiveBottom - configurationGap - configurationMargin;
  const availableAbove = anchor.y - configurationGap - configurationMargin;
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
    const maximumBottom = Math.max(configurationMargin, viewportHeight - configurationMargin - 1);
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
  const maximumTop = Math.max(configurationMargin, viewportHeight - configurationMargin - 1);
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

interface UseConfigurationLayoutOptions {
  providerFocusFrame: RefObject<number | null>;
  active: RefObject<boolean>;
  nodeDeleted: RefObject<boolean>;
  suspendedRef: RefObject<boolean>;
  dock: RefObject<HTMLElement | null>;
  noticeTimer: RefObject<ReturnType<typeof setTimeout> | undefined>;
  models: ModelCapabilities[];
  providerID: string;
  modelID: string;
  providerAvailable: boolean;
  modelAvailable: boolean;
  inputMode: string;
  hasDraft: boolean;
  anchor: SelectedNodeAnchor;
  previousAnchorBounds: RefObject<{ bottom: number; drawerBottom: number | undefined }>;
  setDrawerTransition: Dispatch<SetStateAction<boolean>>;
}

export function useConfigurationLayout({
  providerFocusFrame,
  active,
  nodeDeleted,
  suspendedRef,
  dock,
  noticeTimer,
  models,
  providerID,
  modelID,
  providerAvailable,
  modelAvailable,
  inputMode,
  hasDraft,
  anchor,
  previousAnchorBounds,
  setDrawerTransition,
}: UseConfigurationLayoutOptions): {
  mode: InputMode | undefined;
  layout: ConfigurationDockLayout;
  model: ModelCapabilities | undefined;
  modelDisplay: { name: string; provider: string };
  restoreDockFocus: () => void;
  footerParameters: FooterParameterPartition;
} {
  const restoreDockFocus = useCallback(() => {
    if (providerFocusFrame.current !== null) cancelAnimationFrame(providerFocusFrame.current);
    providerFocusFrame.current = requestAnimationFrame(() => {
      providerFocusFrame.current = null;
      if (active.current && !nodeDeleted.current && !suspendedRef.current) {
        dock.current?.focus({ preventScroll: true });
      }
    });
  }, []);

  useEffect(
    () => () => {
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
      if (providerFocusFrame.current !== null) cancelAnimationFrame(providerFocusFrame.current);
    },
    [],
  );

  const model = useMemo(
    () =>
      hasDraft
        ? models.find((value) =>
            matchesDraftModel(
              { provider_id: providerID, model_id: modelID } as NodeDraft,
              value.provider_id,
              value.id,
            ),
          )
        : undefined,
    [hasDraft, modelID, models, providerID],
  );
  const mode = useMemo(
    () => model?.modes.find((value) => value.id === inputMode),
    [inputMode, model],
  );
  const layout = useMemo(
    () => configurationLayout(anchor),
    [anchor.bottom, anchor.centerX, anchor.drawerBottom, anchor.y],
  );

  useLayoutEffect(() => {
    const previous = previousAnchorBounds.current;
    previousAnchorBounds.current = {
      bottom: anchor.bottom,
      drawerBottom: anchor.drawerBottom,
    };
    const presenceChanged =
      (previous.drawerBottom !== undefined) !== (anchor.drawerBottom !== undefined);
    const drawerHeightChanged =
      previous.bottom === anchor.bottom && previous.drawerBottom !== anchor.drawerBottom;
    if (!presenceChanged && !drawerHeightChanged) return;
    setDrawerTransition(true);
    const timer = setTimeout(() => setDrawerTransition(false), 340);
    return () => clearTimeout(timer);
  }, [anchor.bottom, anchor.drawerBottom, setDrawerTransition]);

  const viewportWidth = window.innerWidth;
  const footerParameters = useMemo(
    () =>
      model && mode
        ? partitionFooterParametersForViewport(model, mode, viewportWidth)
        : { inlineParams: [], moreGroups: [] },
    [mode, model, viewportWidth],
  );

  const modelDisplay = useMemo(() => {
    if (!hasDraft || (!modelID && !providerID)) {
      return { name: "选择模型", provider: "" };
    }
    if (!providerAvailable) {
      return {
        name: modelID || "选择模型",
        provider: "服务商不可用",
      };
    }
    if (!model || !modelAvailable) {
      return {
        name: modelID || "选择模型",
        provider: "模型不可用",
      };
    }
    return {
      name: model.label,
      provider: model.provider_name,
    };
  }, [hasDraft, model, modelAvailable, modelID, providerAvailable, providerID]);

  return { mode, layout, model, modelDisplay, restoreDockFocus, footerParameters };
}

interface UseDraftPanelLifecycleInput {
  nodeID: string;
  controller: NodeDraftController;
  enqueue: (work: () => Promise<void>) => Promise<void>;
  close: () => void;
  closeCanvasLayer: () => void;
  suspended: boolean;
}

export interface DraftPanelLifecycleResult {
  controllerState: DraftControllerSnapshot;
  active: RefObject<boolean>;
  sessionID: RefObject<number>;
  isCurrentSession: (session: number) => boolean;
  nodeDeleted: RefObject<boolean>;
  deletedSources: RefObject<Set<string>>;
  closeIfMissingNode: (cause: unknown) => boolean;
  suspendedRef: RefObject<boolean>;
  dock: RefObject<HTMLElement | null>;
  promptEditorRef: RefObject<PromptEditorHandle | null>;
  closeDeletedNode: () => void;
  enqueueRef: RefObject<(work: () => Promise<void>) => Promise<void>>;
  noticeTimer: RefObject<ReturnType<typeof setTimeout> | undefined>;
  lastConflictNotice: RefObject<string>;
  handledRefreshEpoch: RefObject<number>;
  providerFocusFrame: RefObject<number | null>;
  providerManager: ProviderManagerHandle;
  closeCanvasLayerRef: RefObject<() => void>;
}

export function useDraftPanelLifecycle(
  context: UseDraftPanelLifecycleInput,
): DraftPanelLifecycleResult {
  const { nodeID, controller, enqueue, close, closeCanvasLayer, suspended } = context;

  const dock = useRef<HTMLElement>(null);
  const promptEditorRef = useRef<PromptEditorHandle>(null);
  const controllerState = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const sessionID = useRef(0);
  const handledRefreshEpoch = useRef(controllerState.refreshEpoch);
  const lastConflictNotice = useRef(controllerState.conflictNotice);
  const providerManager = useProviderManager();
  const providerFocusFrame = useRef<number | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const active = useRef(true);
  const nodeDeleted = useRef(false);
  const deletedSources = useRef(new Set<string>());
  const enqueueRef = useRef(enqueue);
  const closeRef = useRef(close);
  const closeCanvasLayerRef = useRef(closeCanvasLayer);
  const suspendedRef = useRef(suspended);
  const controllerRef = useRef(controller);
  enqueueRef.current = enqueue;
  closeRef.current = close;
  closeCanvasLayerRef.current = closeCanvasLayer;
  suspendedRef.current = suspended;
  controllerRef.current = controller;

  useLayoutEffect(() => {
    sessionID.current += 1;
    nodeDeleted.current = false;
    deletedSources.current.clear();
    lastConflictNotice.current = controller.snapshot.conflictNotice;
    handledRefreshEpoch.current = controller.snapshot.refreshEpoch;
    if (noticeTimer.current) {
      clearTimeout(noticeTimer.current);
      noticeTimer.current = undefined;
    }
    const activeController = controller;
    return () => {
      activeController.flushDebounced();
    };
  }, [controller, nodeID]);

  useEffect(() => {
    const flushBeforeUnload = () => {
      controllerRef.current.flushDebounced();
    };
    window.addEventListener("beforeunload", flushBeforeUnload);
    window.addEventListener("pagehide", flushBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", flushBeforeUnload);
      window.removeEventListener("pagehide", flushBeforeUnload);
    };
  }, []);

  const isCurrentSession = useCallback(
    (session: number) => active.current && !nodeDeleted.current && sessionID.current === session,
    [],
  );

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

  return {
    controllerState,
    active,
    sessionID,
    isCurrentSession,
    nodeDeleted,
    deletedSources,
    closeIfMissingNode,
    suspendedRef,
    dock,
    promptEditorRef,
    closeDeletedNode,
    enqueueRef,
    noticeTimer,
    lastConflictNotice,
    handledRefreshEpoch,
    providerFocusFrame,
    providerManager,
    closeCanvasLayerRef,
  };
}

interface UseDraftPanelStateInput {
  nodeID: string;
  controllerState: DraftControllerSnapshot;
  anchor: SelectedNodeAnchor;
  activeTask: TaskSummary | undefined;
}

export interface DraftPanelStateResult {
  setDraftReady: (ready: boolean) => void;
  setNode: Dispatch<SetStateAction<Node | undefined>>;
  setModels: Dispatch<SetStateAction<ModelCapabilities[]>>;
  setError: Dispatch<SetStateAction<string>>;
  setSources: Dispatch<SetStateAction<Record<string, Node>>>;
  draft: NodeDraft | undefined;
  setPickerOpen: Dispatch<SetStateAction<boolean>>;
  setDropHover: Dispatch<SetStateAction<boolean>>;
  setActiveSlot: Dispatch<SetStateAction<string | null>>;
  resumedFromSuspension: RefObject<boolean>;
  readOnly: boolean;
  setModelPopoverOpen: Dispatch<SetStateAction<boolean>>;
  setValidationIssues: Dispatch<SetStateAction<ValidationIssues>>;
  clearValidationIssues: () => void;
  readOnlyRef: RefObject<boolean>;
  setNotice: Dispatch<SetStateAction<string>>;
  models: ModelCapabilities[];
  previousAnchorBounds: RefObject<{ bottom: number; drawerBottom: number | undefined }>;
  setDrawerTransition: Dispatch<SetStateAction<boolean>>;
  sources: Record<string, Node>;
  node: Node | undefined;
  slotTracker: DraftReferenceSlotTracker;
  submittingRef: RefObject<boolean>;
  setSubmitting: Dispatch<SetStateAction<boolean>>;
  activeSlot: string | null;
  notice: string;
  drawerTransition: boolean;
  pickerOpen: boolean;
  modelPopoverOpen: boolean;
  dropHover: boolean;
  validationIssues: ValidationIssues;
  error: string;
  submitting: boolean;
}

export function useDraftPanelState(context: UseDraftPanelStateInput): DraftPanelStateResult {
  const { nodeID, controllerState, anchor, activeTask } = context;

  const [trackedNodeID, setTrackedNodeID] = useState(nodeID);
  const [node, setNode] = useState<Node>();
  const [draftReady, setDraftReady] = useState(true);
  const [models, setModels] = useState<ModelCapabilities[]>(
    () => getCachedModels(anchor.type) ?? [],
  );
  const [sources, setSources] = useState<Record<string, Node>>({});
  const [pickerOpen, setPickerOpen] = useState(false);
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [error, setError] = useState("");
  const [validationIssues, setValidationIssues] =
    useState<ValidationIssues>(EMPTY_VALIDATION_ISSUES);
  const [notice, setNotice] = useState("");
  const [drawerTransition, setDrawerTransition] = useState(false);
  const previousAnchorBounds = useRef({
    bottom: anchor.bottom,
    drawerBottom: anchor.drawerBottom,
  });
  const [dropHover, setDropHover] = useState(false);
  const [activeSlot, setActiveSlot] = useState<string | null>(null);
  const [slotTracker, setSlotTracker] = useState(() => new DraftReferenceSlotTracker());
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const resumedFromSuspension = useRef(false);

  if (trackedNodeID !== nodeID) {
    setTrackedNodeID(nodeID);
    setNode(undefined);
    setDraftReady(true);
    setModels(getCachedModels(anchor.type) ?? []);
    setSources({});
    setPickerOpen(false);
    setModelPopoverOpen(false);
    setError("");
    setValidationIssues(EMPTY_VALIDATION_ISSUES);
    setNotice("");
    setDrawerTransition(false);
    setDropHover(false);
    setActiveSlot(null);
    setSubmitting(false);
    setSlotTracker(new DraftReferenceSlotTracker());
  }

  useLayoutEffect(() => {
    submittingRef.current = false;
    previousAnchorBounds.current = {
      bottom: anchor.bottom,
      drawerBottom: anchor.drawerBottom,
    };
  }, [nodeID]);

  const clearValidationIssues = useCallback(() => {
    setValidationIssues((current) =>
      current.errors.length || current.warnings.length || current.draftKey
        ? EMPTY_VALIDATION_ISSUES
        : current,
    );
  }, []);

  const draft = draftReady ? controllerState.effectiveDraft : undefined;
  const readOnly = Boolean(activeTask) || submitting;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly || submittingRef.current;

  return {
    setDraftReady,
    setNode,
    setModels,
    setError,
    setSources,
    draft,
    setPickerOpen,
    setDropHover,
    setActiveSlot,
    resumedFromSuspension,
    readOnly,
    setModelPopoverOpen,
    setValidationIssues,
    clearValidationIssues,
    readOnlyRef,
    setNotice,
    models,
    previousAnchorBounds,
    setDrawerTransition,
    sources,
    node,
    slotTracker,
    submittingRef,
    setSubmitting,
    activeSlot,
    notice,
    drawerTransition,
    pickerOpen,
    modelPopoverOpen,
    dropHover,
    validationIssues,
    error,
    submitting,
  };
}
