import type { FooterParameterPartition } from "@/features/configuration/draftHelpers";
import type { DraftControllerSnapshot } from "@/features/configuration/nodeDraftController";
import type { ProviderManagerHandle } from "@/features/providers/ProviderManagerContext";
import type { InputMode } from "@/mygo";
import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { type PromptEditorHandle } from "./PromptEditor";
import { useProviderManager } from "@/features/providers/ProviderManagerContext";
import { type ModelCapabilities, type Node, type NodeDraft, type TaskSummary } from "@/mygo";
import {
  footerDesiredWidth,
  footerMaxWidth,
  footerMinimumWidth,
  partitionFooterParametersForViewport,
} from "./draftHelpers";
import { isMissingNode } from "@/lib/errorMessages";
import { DraftReferenceSlotTracker } from "./draftReferenceSlots";
import type { NodeDraftController } from "./nodeDraftController";
import { type SelectedNodeAnchor } from "./NodeConfiguration";

const configurationGap = 12;
const configurationMargin = 16;
const configurationMinimumHeight = 220;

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
  noticeTimer: RefObject<number | undefined>;
  models: ModelCapabilities[];
  draft: NodeDraft | undefined;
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
  draft,
  anchor,
  previousAnchorBounds,
  setDrawerTransition,
}: UseConfigurationLayoutOptions): {
  mode: InputMode | undefined;
  layout: {
    left: number;
    top?: number;
    bottom?: number;
    width: number;
    maxHeight: number;
    placement: "above" | "below" | "viewport";
  };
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

  const model = models.find(
    (value) => value.provider_id === draft?.provider_id && value.id === draft?.model_id,
  );
  const mode = model?.modes.find((value) => value.id === draft?.input_mode);
  const layout = configurationLayout(
    anchor,
    model && mode ? footerDesiredWidth(model, mode) : footerMinimumWidth,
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
  }, [anchor.bottom, anchor.drawerBottom]);
  const footerParameters =
    model && mode
      ? partitionFooterParametersForViewport(model, mode, window.innerWidth, configurationMargin)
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
  return { mode, layout, model, modelDisplay, restoreDockFocus, footerParameters };
}

interface UseDraftPanelLifecycleInput {
  controller: NodeDraftController;
  enqueue: (work: () => Promise<void>) => Promise<void>;
  close: () => void;
  closeCanvasLayer: () => void;
  suspended: boolean;
}

interface DraftPanelLifecycleResult {
  modelsRef: RefObject<ModelCapabilities[]>;
  controllerState: DraftControllerSnapshot;
  current: RefObject<NodeDraft | undefined>;
  active: RefObject<boolean>;
  nodeDeleted: RefObject<boolean>;
  deletedSources: RefObject<Set<string>>;
  closeIfMissingNode: (cause: unknown) => boolean;
  suspendedRef: RefObject<boolean>;
  dock: RefObject<HTMLElement | null>;
  promptEditorRef: RefObject<PromptEditorHandle | null>;
  closeDeletedNode: () => void;
  enqueueRef: RefObject<(work: () => Promise<void>) => Promise<void>>;
  noticeTimer: RefObject<number | undefined>;
  lastConflictNotice: RefObject<string>;
  handledRefreshEpoch: RefObject<number>;
  providerFocusFrame: RefObject<number | null>;
  providerManager: ProviderManagerHandle;
  closeCanvasLayerRef: RefObject<() => void>;
}

export function useDraftPanelLifecycle(
  context: UseDraftPanelLifecycleInput,
): DraftPanelLifecycleResult {
  const { controller, enqueue, close, closeCanvasLayer, suspended } = context;

  const dock = useRef<HTMLElement>(null);
  const current = useRef<NodeDraft | undefined>(undefined);
  const promptEditorRef = useRef<PromptEditorHandle>(null);
  const controllerState = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const handledRefreshEpoch = useRef(controllerState.refreshEpoch);
  const lastConflictNotice = useRef("");
  const providerManager = useProviderManager();
  const providerFocusFrame = useRef<number | null>(null);
  const modelsRef = useRef<ModelCapabilities[]>([]);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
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
  return {
    modelsRef,
    controllerState,
    current,
    active,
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
  modelsRef: RefObject<ModelCapabilities[]>;
  controllerState: DraftControllerSnapshot;
  anchor: SelectedNodeAnchor;
  activeTask: TaskSummary | undefined;
}

interface DraftPanelStateResult {
  setDraftState: Dispatch<SetStateAction<NodeDraft | undefined>>;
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
  setValidationIssues: Dispatch<SetStateAction<{ errors: string[]; warnings: string[] }>>;
  readOnlyRef: RefObject<boolean>;
  setSubmitBlockedByDraftFailure: Dispatch<SetStateAction<boolean>>;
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
  validationIssues: { errors: string[]; warnings: string[] };
  error: string;
  draftGateMessage: string;
  submitting: boolean;
}

export function useDraftPanelState(context: UseDraftPanelStateInput): DraftPanelStateResult {
  const { modelsRef, controllerState, anchor, activeTask } = context;

  const [node, setNode] = useState<Node>();
  const [draft, setDraftState] = useState<NodeDraft>();
  const [models, setModels] = useState<ModelCapabilities[]>([]);
  modelsRef.current = models;
  const [sources, setSources] = useState<Record<string, Node>>({});
  const [pickerOpen, setPickerOpen] = useState(false);
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [error, setError] = useState("");
  const [submitBlockedByDraftFailure, setSubmitBlockedByDraftFailure] = useState(false);
  const hasDraftFailure = controllerState.hasFailure;
  const draftGateMessage =
    submitBlockedByDraftFailure && hasDraftFailure ? "草稿保存失败，无法生成" : "";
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
  const [slotTracker] = useState(() => new DraftReferenceSlotTracker());
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const resumedFromSuspension = useRef(false);
  const readOnly = Boolean(activeTask) || submitting;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly || submittingRef.current;
  return {
    setDraftState,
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
    readOnlyRef,
    setSubmitBlockedByDraftFailure,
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
    draftGateMessage,
    submitting,
  };
}
