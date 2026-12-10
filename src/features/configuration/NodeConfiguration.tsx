import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react";
import {
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import {
  api,
  formatApiError,
  type ModelCapabilities,
  type Node,
  type NodeDraft,
  type PromptToken,
  type TaskSummary,
} from "@/api/client";
import { subscribeResourceChanges } from "@/api/events";
import {
  enqueueEntityWrite,
  flushEntityWriter,
  useEntityWriter,
  type EntityWriterResult,
} from "@/api/useEntityWriter";
import { NodeNameContext } from "@/components/shared/NodeNameControl";
import { isMissingNode } from "@/lib/errorMessages";
import { EMPTY_PROMPT_TOKENS, promptTokensEqual } from "@/lib/promptTokens";
import { taskAllowedActions, type TaskAction, type TaskActionFailure } from "@/lib/taskState";
import {
  ConfigurationOptionsProvider,
  formatConfigurationError,
  getCachedModels,
  loadModelsCached,
} from "./ConfigurationControls";
import { ConfigurationFooter, useViewportSize } from "./configurationFooter";
import {
  ConfigurationDockShell,
  ConfigurationFeedback,
  ConfigurationModeRow,
  ConfigurationNotice,
  ConfigurationPromptWell,
  ConfigurationTaskFeedback,
  ConfigurationTextReferences,
  ConfigurationWarningStrip,
} from "./configurationPanelView";
import { ConfigurationReferences, useNodeReferenceActions } from "./configurationReferences";
import { projectReferenceSlots } from "./referenceSlotOrdering";
import {
  buildValidationKey,
  collectReferencedAssetKey,
  collectSourceTypes,
  configurationLayout,
  evaluateDraftReadiness,
  formatModelDisplay,
  matchesDraftModel,
  partitionFooterParametersForViewport,
  referenceQuotaEntries,
  resolveReferenceSlotKind,
  shouldRefreshForChange,
  type SelectedNodeAnchor,
} from "./draftFormHelpers";
import { PromptEditor, type PromptEditorHandle } from "./PromptEditor";
import { ReferencePicker } from "./ReferencePickerPanel";

export interface NodeConfigurationProps {
  nodeID: string;
  projectID: string;
  anchor: SelectedNodeAnchor;
  suspended: boolean;
  activeTask?: TaskSummary;
  failureTask: TaskSummary | null;
  taskActionError?: TaskActionFailure;
  taskActionErrorTask?: TaskSummary;
  onTaskActionErrorDismiss?: (taskID: string) => void;
  pendingTaskAction?: TaskAction;
  onTaskAction?: (action: TaskAction, taskID: string) => Promise<void> | void;
  enqueue: (work: () => Promise<void>) => Promise<void>;
  onUndo?: () => Promise<void>;
  close: () => void;
  closeCanvasLayer: () => void;
  registerPromptEditorFlush?: (flush: (() => void) | null) => void;
}

interface ValidationIssues {
  draftKey: string;
  errors: string[];
  warnings: string[];
}

interface TypeChangeRecovery {
  nodeType: string;
  reloadModels: boolean;
  reloadDraft: boolean;
}

const EMPTY_PARAMS: Record<string, string> = {};
const EMPTY_ROLE_KINDS: Record<string, string[]> = {};
const EMPTY_ROLES: string[] = [];
const EMPTY_TASK_ACTIONS: TaskAction[] = [];
const EMPTY_VALIDATION_ISSUES: ValidationIssues = { draftKey: "", errors: [], warnings: [] };

function ignoreTaskActionErrorDismiss(): void {}

export function NodeConfiguration(props: NodeConfigurationProps): ReactElement {
  const {
    nodeID,
    projectID,
    anchor,
    suspended,
    activeTask,
    failureTask,
    onUndo,
    close,
    closeCanvasLayer,
    registerPromptEditorFlush,
    onTaskActionErrorDismiss = ignoreTaskActionErrorDismiss,
  } = props;
  const nodeNames = useContext(NodeNameContext);
  const readinessStatusID = useId();

  const dock = useRef<HTMLElement>(null);
  const promptEditorRef = useRef<PromptEditorHandle>(null);
  const active = useRef(true);
  const nodeDeleted = useRef(false);
  const sessionID = useRef(0);
  const sourceLoadSeq = useRef(0);
  const deletedSources = useRef(new Set<string>());
  const providerFocusFrame = useRef<number | null>(null);
  const closeRef = useRef(close);
  const closeCanvasLayerRef = useRef(closeCanvasLayer);
  const suspendedRef = useRef(suspended);
  const submittingRef = useRef(false);
  const submittingValidationRef = useRef(false);
  const taskLockedRef = useRef(Boolean(activeTask));
  const resumedFromSuspension = useRef(false);
  const previousAnchorBounds = useRef({ bottom: anchor.bottom, drawerBottom: anchor.drawerBottom });
  const drawerTransitionTimer = useRef<number | undefined>(undefined);
  closeRef.current = close;
  closeCanvasLayerRef.current = closeCanvasLayer;
  suspendedRef.current = suspended;
  taskLockedRef.current = Boolean(activeTask);

  const [trackedNodeID, setTrackedNodeID] = useState(nodeID);
  const [node, setNode] = useState<Node>();
  const [serverDraft, setServerDraft] = useState<NodeDraft>();
  const [promptResetEpoch, setPromptResetEpoch] = useState(0);
  const [models, setModels] = useState<ModelCapabilities[]>(
    () => getCachedModels(anchor.type) ?? [],
  );
  const [sources, setSources] = useState<Record<string, Node>>({});
  const [pickerOpen, setPickerOpen] = useState(false);
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [error, setError] = useState("");
  const [mutationError, setMutationError] = useState("");
  const [typeChangeRecovery, setTypeChangeRecovery] = useState<TypeChangeRecovery | null>(null);
  const [notice, setNotice] = useState("");
  const [validationIssues, setValidationIssues] =
    useState<ValidationIssues>(EMPTY_VALIDATION_ISSUES);
  const [drawerTransition, setDrawerTransition] = useState(false);
  const [dropHover, setDropHover] = useState(false);
  const [activeSlot, setActiveSlot] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [pendingMutations, setPendingMutations] = useState(0);
  const [pendingModelSwitchCount, setPendingModelSwitchCount] = useState(0);
  const { width: viewportWidth } = useViewportSize();

  const mutationRetryRef = useRef<(() => void) | null>(null);
  const [hasRetryableMutation, setHasRetryableMutation] = useState(false);
  const mutationErrorRef = useRef(mutationError);
  mutationErrorRef.current = mutationError;
  const resetUploadTrackingRef = useRef<(clearQueue?: boolean) => void>(() => {});
  const resetPendingReordersRef = useRef<() => void>(() => {});
  const createReorderChainAborterRef = useRef<() => () => void>(() => () => {});

  if (trackedNodeID !== nodeID) {
    setTrackedNodeID(nodeID);
    setNode(undefined);
    setServerDraft(undefined);
    setPromptResetEpoch(0);
    setModels(getCachedModels(anchor.type) ?? []);
    setSources({});
    setPickerOpen(false);
    setModelPopoverOpen(false);
    setError("");
    setMutationError("");
    setHasRetryableMutation(false);
    setTypeChangeRecovery(null);
    setNotice("");
    setValidationIssues(EMPTY_VALIDATION_ISSUES);
    setDrawerTransition(false);
    setDropHover(false);
    setActiveSlot(null);
    setSubmitting(false);
    setPendingMutations(0);
    setPendingModelSwitchCount(0);
    mutationRetryRef.current = null;
    resetUploadTrackingRef.current(false);
    resetPendingReordersRef.current();
  }

  const readOnly = Boolean(activeTask) || submitting;
  const pendingModelSwitch = pendingModelSwitchCount > 0;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly || submittingRef.current;

  const isCurrentSession = useCallback(
    (session: number) => active.current && !nodeDeleted.current && sessionID.current === session,
    [],
  );

  const clearValidationIssues = useCallback(() => {
    setValidationIssues((current) =>
      current.errors.length || current.warnings.length || current.draftKey
        ? EMPTY_VALIDATION_ISSUES
        : current,
    );
  }, []);

  const serverDraftRef = useRef(serverDraft);
  serverDraftRef.current = serverDraft;
  const activeNodeIDRef = useRef(nodeID);
  activeNodeIDRef.current = nodeID;
  const promptWriterRef = useRef<EntityWriterResult<PromptToken[]> | null>(null);

  const applyServerDraft = useCallback(
    (nextDraft: NodeDraft, allowPromptReset: boolean): boolean => {
      const current = serverDraftRef.current;
      if (current && nextDraft.revision < current.revision) {
        return false;
      }
      const previousPrompt = current?.prompt;
      serverDraftRef.current = nextDraft;
      setServerDraft(nextDraft);
      if (
        allowPromptReset &&
        !promptWriterRef.current?.isDirty &&
        previousPrompt !== undefined &&
        !promptTokensEqual(previousPrompt, nextDraft.prompt)
      ) {
        setPromptResetEpoch((epoch) => epoch + 1);
      }
      return true;
    },
    [],
  );

  const writePrompt = useCallback(
    async (targetNodeID: string, prompt: PromptToken[]): Promise<PromptToken[]> => {
      const saved = await api.nodes.updateNodeConfig(targetNodeID, { prompt });
      if (active.current && !nodeDeleted.current && activeNodeIDRef.current === targetNodeID) {
        applyServerDraft(saved, false);
      }
      return saved.prompt;
    },
    [applyServerDraft],
  );

  const formatWriterError = useCallback(
    (cause: unknown) => formatApiError(cause, "configuration", "节点配置保存失败"),
    [],
  );

  const promptWriter = useEntityWriter({
    entityID: nodeID,
    serverValue: serverDraft?.prompt ?? EMPTY_PROMPT_TOKENS,
    write: writePrompt,
    debounceMs: 300,
    formatError: formatWriterError,
    isEqual: promptTokensEqual,
  });
  promptWriterRef.current = promptWriter;

  // 切节点渲染期保留旧编辑器会话可写上下文，待 useLayoutEffect 冲刷完旧 IME 文本后再切换
  const promptSessionRef = useRef({
    nodeID,
    hasDraft: Boolean(serverDraft),
    readOnly,
    nodeDeleted: false,
    value: promptWriter.value,
  });
  if (promptSessionRef.current.nodeID === nodeID) {
    promptSessionRef.current = {
      nodeID,
      hasDraft: Boolean(serverDraft),
      readOnly,
      nodeDeleted: nodeDeleted.current,
      value: promptWriter.value,
    };
  }

  const closeDeletedNode = useCallback(() => {
    if (nodeDeleted.current) return;
    nodeDeleted.current = true;
    if (promptSessionRef.current.nodeID === activeNodeIDRef.current) {
      promptSessionRef.current.nodeDeleted = true;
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

  const loadSources = useCallback(
    async (sourceIDs: string[], session: number) => {
      if (!isCurrentSession(session)) return;
      const seq = ++sourceLoadSeq.current;
      const liveIDs = sourceIDs.filter((sourceID) => !deletedSources.current.has(sourceID));
      if (!liveIDs.length) {
        setSources((current) => (Object.keys(current).length ? {} : current));
        return;
      }
      const settled = await Promise.allSettled(
        liveIDs.map((sourceID) => api.nodes.getNode(sourceID)),
      );
      if (!isCurrentSession(session) || sourceLoadSeq.current !== seq) return;
      const records = settled.flatMap((result) =>
        result.status === "fulfilled" && !deletedSources.current.has(result.value.id)
          ? [result.value]
          : [],
      );
      setSources(Object.fromEntries(records.map((record) => [record.id, record])));
    },
    [isCurrentSession],
  );

  const loadNodeAndDraft = useCallback(
    async (session: number, forceModels: boolean, isRefresh: boolean) => {
      const modelsPromise = loadModelsCached(anchor.type, forceModels);
      const [nodeRecord, latestDraft] = await Promise.all([
        api.nodes.getNode(nodeID),
        api.nodes.getNodeDraft(nodeID),
      ]);
      if (!isCurrentSession(session)) return;
      const currentDraft = serverDraftRef.current;
      if (currentDraft && latestDraft.revision < currentDraft.revision) return;
      setNode(nodeRecord);
      applyServerDraft(latestDraft, isRefresh);
      if (!isRefresh) setError("");
      clearValidationIssues();

      const sourceIDs = latestDraft.references
        .filter((slot) => slot.kind === "node_reference")
        .map((slot) => slot.source_node_id);
      void loadSources(sourceIDs, session);

      const resolvedModels =
        nodeRecord.type === anchor.type
          ? await modelsPromise
          : await loadModelsCached(nodeRecord.type, forceModels);
      if (!isCurrentSession(session)) return;
      setModels(resolvedModels);
    },
    [anchor.type, applyServerDraft, clearValidationIssues, isCurrentSession, loadSources, nodeID],
  );

  useLayoutEffect(() => {
    sessionID.current += 1;
    sourceLoadSeq.current = 0;
    nodeDeleted.current = false;
    deletedSources.current.clear();
    submittingRef.current = false;
    submittingValidationRef.current = false;
    mutationRetryRef.current = null;
    resetUploadTrackingRef.current(true);
    window.clearTimeout(drawerTransitionTimer.current);
    previousAnchorBounds.current = { bottom: anchor.bottom, drawerBottom: anchor.drawerBottom };
    promptSessionRef.current = {
      nodeID,
      hasDraft: Boolean(serverDraftRef.current),
      readOnly: readOnlyRef.current,
      nodeDeleted: false,
      value: promptWriterRef.current?.value ?? EMPTY_PROMPT_TOKENS,
    };
    return () => {
      promptEditorRef.current?.flushPendingComposition();
      void promptWriterRef.current?.flush().catch(() => {});
    };
  }, [nodeID]);

  useEffect(() => {
    active.current = true;
    const session = sessionID.current;
    void loadNodeAndDraft(session, false, false).catch((cause) => {
      if (!isCurrentSession(session) || closeIfMissingNode(cause)) return;
      setError(formatConfigurationError(cause));
    });
    return () => {
      active.current = false;
    };
  }, [closeIfMissingNode, isCurrentSession, loadNodeAndDraft]);

  useEffect(() => {
    const flushBeforeUnload = () => {
      promptEditorRef.current?.flushPendingComposition();
      void promptWriterRef.current?.flush().catch(() => {});
    };
    window.addEventListener("beforeunload", flushBeforeUnload);
    window.addEventListener("pagehide", flushBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", flushBeforeUnload);
      window.removeEventListener("pagehide", flushBeforeUnload);
    };
  }, []);

  useEffect(() => {
    if (!registerPromptEditorFlush) return;
    registerPromptEditorFlush(() => {
      promptEditorRef.current?.flushPendingComposition();
      void promptWriterRef.current?.flush().catch(() => {});
    });
    return () => registerPromptEditorFlush(null);
  }, [registerPromptEditorFlush]);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (!suspendedRef.current) {
        dock.current?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [nodeID]);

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

  useLayoutEffect(() => {
    const previous = previousAnchorBounds.current;
    previousAnchorBounds.current = { bottom: anchor.bottom, drawerBottom: anchor.drawerBottom };
    const sameBottom = Math.abs(previous.bottom - anchor.bottom) < 0.5;
    const presenceChanged =
      (previous.drawerBottom !== undefined) !== (anchor.drawerBottom !== undefined);
    const heightChanged =
      sameBottom && Math.abs((previous.drawerBottom ?? 0) - (anchor.drawerBottom ?? 0)) >= 0.5;
    if (presenceChanged || heightChanged) {
      window.clearTimeout(drawerTransitionTimer.current);
      setDrawerTransition(true);
      drawerTransitionTimer.current = window.setTimeout(() => setDrawerTransition(false), 340);
    } else if (!sameBottom) {
      window.clearTimeout(drawerTransitionTimer.current);
      setDrawerTransition(false);
    }
  }, [anchor.bottom, anchor.drawerBottom]);

  useEffect(
    () => () => {
      if (providerFocusFrame.current !== null) cancelAnimationFrame(providerFocusFrame.current);
      window.clearTimeout(drawerTransitionTimer.current);
    },
    [],
  );

  const effectiveDraft = useMemo(
    () => (serverDraft ? { ...serverDraft, prompt: promptWriter.value } : undefined),
    [promptWriter.value, serverDraft],
  );

  const referenceKey = useMemo(
    () =>
      (serverDraft?.references ?? [])
        .filter((slot) => slot.kind === "node_reference")
        .map((slot) => slot.source_node_id)
        .sort()
        .join("|"),
    [serverDraft?.references],
  );

  useEffect(() => {
    const session = sessionID.current;
    if (!isCurrentSession(session)) return;
    const ids = [...new Set(referenceKey ? referenceKey.split("|") : [])];
    void loadSources(ids, session);
  }, [isCurrentSession, loadSources, referenceKey]);

  const referencedAssetKey = useMemo(
    () => collectReferencedAssetKey(node, serverDraft, sources),
    [node, serverDraft, sources],
  );

  useEffect(() => {
    const session = sessionID.current;
    const sourceIDs = new Set(referenceKey ? referenceKey.split("|") : []);
    const assetIDs = new Set(referencedAssetKey ? referencedAssetKey.split("|") : []);
    return subscribeResourceChanges((change) => {
      if (!isCurrentSession(session)) return;
      if (change.resource === "node" && change.kind === "deleted" && change.id === nodeID) {
        closeDeletedNode();
        return;
      }
      if (change.resource === "node" && change.kind === "restored" && change.id) {
        deletedSources.current.delete(change.id);
      }
      if (!shouldRefreshForChange(change, nodeID, sourceIDs, assetIDs)) return;
      if (
        change.resource === "node" &&
        change.kind === "deleted" &&
        change.id &&
        sourceIDs.has(change.id)
      ) {
        const deletedSourceID = change.id;
        deletedSources.current.add(deletedSourceID);
        setSources((current) => {
          const next = { ...current };
          delete next[deletedSourceID];
          return next;
        });
      }
      const forceModels = change.resource === "provider";
      void enqueueEntityWrite(nodeID, async () => {
        if (!isCurrentSession(session)) return;
        try {
          await loadNodeAndDraft(session, forceModels, true);
        } catch (cause) {
          if (!isCurrentSession(session) || closeIfMissingNode(cause)) return;
          setError(formatConfigurationError(cause));
        }
      }).catch(() => {});
    });
  }, [
    closeDeletedNode,
    closeIfMissingNode,
    isCurrentSession,
    loadNodeAndDraft,
    nodeID,
    referenceKey,
    referencedAssetKey,
  ]);

  const model = useMemo(
    () =>
      serverDraft
        ? models.find((candidate) =>
            matchesDraftModel(serverDraft, candidate.provider_id, candidate.id),
          )
        : undefined,
    [models, serverDraft],
  );
  const mode = useMemo(
    () => model?.modes.find((candidate) => candidate.id === serverDraft?.input_mode),
    [model, serverDraft?.input_mode],
  );
  const layout = configurationLayout(anchor);
  const footerParameters = useMemo(
    () =>
      model && mode
        ? partitionFooterParametersForViewport(model, mode, viewportWidth)
        : { inlineParams: [], moreGroups: [] },
    [mode, model, viewportWidth],
  );
  const modelDisplay = useMemo(() => formatModelDisplay(serverDraft, model), [model, serverDraft]);

  const sourceTypes = useMemo(() => collectSourceTypes(node, sources), [node, sources]);

  const isTextReference = useCallback(
    (slot: { kind: string; source_node_id: string }) =>
      slot.kind === "node_reference" && sourceTypes[slot.source_node_id] === "text",
    [sourceTypes],
  );

  const slotKind = useCallback(
    (slot: Parameters<typeof resolveReferenceSlotKind>[0]) =>
      resolveReferenceSlotKind(slot, sourceTypes),
    [sourceTypes],
  );

  const roleKinds = mode?.roles ?? EMPTY_ROLE_KINDS;
  const roles = useMemo(() => (mode?.roles ? Object.keys(mode.roles) : EMPTY_ROLES), [mode?.roles]);
  const orderedImageMode = Boolean(serverDraft?.ordered_image_mode);
  const referenceAdmission = serverDraft?.reference_admission;

  const restoreDockFocus = useCallback(() => {
    if (providerFocusFrame.current !== null) cancelAnimationFrame(providerFocusFrame.current);
    providerFocusFrame.current = requestAnimationFrame(() => {
      providerFocusFrame.current = null;
      if (active.current && !nodeDeleted.current && !suspendedRef.current) {
        dock.current?.focus({ preventScroll: true });
      }
    });
  }, []);

  const resolvePickerCloseFocus = useCallback((): HTMLElement | true => {
    const addButton = dock.current?.querySelector<HTMLButtonElement>(
      '[data-testid="reference-slot-add"]',
    );
    if (!addButton || addButton.disabled) return dock.current ?? true;
    return true;
  }, []);

  const clearMutationErrorState = useCallback(() => {
    setMutationError("");
    setHasRetryableMutation(false);
    mutationRetryRef.current = null;
  }, []);

  const reportMutationError = useCallback(
    (cause: unknown, expectedSession: number, retryFn?: () => void) => {
      if (!isCurrentSession(expectedSession) || closeIfMissingNode(cause)) return;
      const message = formatConfigurationError(cause);
      setError(message);
      setMutationError(message);
      mutationRetryRef.current = retryFn ?? null;
      setHasRetryableMutation(Boolean(retryFn));
    },
    [closeIfMissingNode, isCurrentSession],
  );

  const clearMutationError = useCallback(() => {
    clearMutationErrorState();
    setError("");
  }, [clearMutationErrorState]);

  const runConfigMutation = useCallback(
    async (
      mutation: (currentNodeID: string) => Promise<NodeDraft>,
      expectedSession: number,
      retryFn?: () => void,
    ): Promise<NodeDraft | undefined> => {
      if (!isCurrentSession(expectedSession) || readOnlyRef.current) return undefined;
      setError("");
      clearMutationErrorState();
      clearValidationIssues();
      const targetNodeID = nodeID;
      setPendingMutations((count) => count + 1);
      try {
        const saved = await enqueueEntityWrite(targetNodeID, () => mutation(targetNodeID));
        if (!isCurrentSession(expectedSession)) return saved;
        applyServerDraft(saved, false);
        clearMutationErrorState();
        return saved;
      } catch (cause) {
        reportMutationError(cause, expectedSession, retryFn);
        throw cause;
      } finally {
        if (isCurrentSession(expectedSession)) {
          setPendingMutations((count) => Math.max(0, count - 1));
        }
      }
    },
    [
      applyServerDraft,
      clearMutationErrorState,
      clearValidationIssues,
      isCurrentSession,
      nodeID,
      reportMutationError,
    ],
  );

  const editPrompt = useCallback(
    (nextPrompt: PromptToken[]) => {
      const promptSession = promptSessionRef.current;
      if (!promptSession.hasDraft || promptSession.nodeDeleted || promptSession.readOnly) return;
      if (promptTokensEqual(promptSession.value, nextPrompt)) return;
      promptSession.value = nextPrompt;
      if (active.current && activeNodeIDRef.current === promptSession.nodeID) {
        setError("");
        clearValidationIssues();
      }
      promptWriterRef.current?.onChange(nextPrompt);
    },
    [clearValidationIssues],
  );

  const flushPrompt = useCallback(() => {
    promptWriterRef.current?.onBlur();
  }, []);

  const changeModel = useCallback(
    (providerID: string, modelID: string) => {
      const session = sessionID.current;
      const nextModel = models.find(
        (candidate) => candidate.provider_id === providerID && candidate.id === modelID,
      );
      if (!serverDraftRef.current || !nextModel || readOnlyRef.current) return;
      setPendingModelSwitchCount((count) => count + 1);
      void runConfigMutation(
        (targetNodeID) =>
          api.nodes.updateNodeConfig(targetNodeID, {
            provider_id: providerID,
            model_id: modelID,
          }),
        session,
        () => changeModel(providerID, modelID),
      )
        .catch(() => {})
        .finally(() => {
          if (isCurrentSession(session)) {
            setPendingModelSwitchCount((count) => Math.max(0, count - 1));
          }
        });
    },
    [isCurrentSession, models, runConfigMutation],
  );

  const changeInputMode = useCallback(
    (nextModeID: string) => {
      const session = sessionID.current;
      const currentDraft = serverDraftRef.current;
      if (!currentDraft || !model || readOnlyRef.current) return;
      const expectedProviderID = currentDraft.provider_id;
      const expectedModelID = currentDraft.model_id;
      void runConfigMutation(
        (targetNodeID) =>
          api.nodes.updateNodeConfig(targetNodeID, {
            input_mode: nextModeID,
            expected_provider_id: expectedProviderID,
            expected_model_id: expectedModelID,
          }),
        session,
        () => changeInputMode(nextModeID),
      ).catch(() => {});
    },
    [model, runConfigMutation],
  );

  const changeParameter = useCallback(
    (key: string, value: string) => {
      const session = sessionID.current;
      const currentDraft = serverDraftRef.current;
      if (!currentDraft || readOnlyRef.current) return;
      const expectedProviderID = currentDraft.provider_id;
      const expectedModelID = currentDraft.model_id;
      void runConfigMutation(
        (targetNodeID) =>
          api.nodes.updateNodeConfig(targetNodeID, {
            params: { [key]: value },
            expected_provider_id: expectedProviderID,
            expected_model_id: expectedModelID,
          }),
        session,
        () => changeParameter(key, value),
      ).catch(() => {});
    },
    [runConfigMutation],
  );

  const runTypeSwitchRecovery = useCallback(
    async (
      targetNodeID: string,
      targetType: string,
      reloadModels: boolean,
      reloadDraft: boolean,
      session: number,
    ) => {
      const [modelsResult, draftResult] = await Promise.allSettled([
        reloadModels ? loadModelsCached(targetType) : Promise.resolve(null),
        reloadDraft ? api.nodes.getNodeDraft(targetNodeID) : Promise.resolve(null),
      ]);
      if (!isCurrentSession(session)) return;
      let stillReloadModels = false;
      let stillReloadDraft = false;
      let failureCause: unknown = null;
      if (reloadModels) {
        if (modelsResult.status === "fulfilled" && modelsResult.value !== null) {
          setModels(modelsResult.value);
        } else if (modelsResult.status === "rejected") {
          stillReloadModels = true;
          failureCause ??= modelsResult.reason;
        }
      }
      if (reloadDraft) {
        if (draftResult.status === "fulfilled" && draftResult.value !== null) {
          applyServerDraft(draftResult.value, true);
        } else if (draftResult.status === "rejected") {
          stillReloadDraft = true;
          failureCause ??= draftResult.reason;
        }
      }
      if (stillReloadModels || stillReloadDraft) {
        if (closeIfMissingNode(failureCause)) return;
        const message = formatConfigurationError(failureCause);
        setTypeChangeRecovery({
          nodeType: targetType,
          reloadModels: stillReloadModels,
          reloadDraft: stillReloadDraft,
        });
        setError(message);
        setMutationError(message);
        setHasRetryableMutation(false);
        mutationRetryRef.current = null;
        return;
      }
      setTypeChangeRecovery(null);
      setError("");
      clearMutationErrorState();
    },
    [applyServerDraft, clearMutationErrorState, closeIfMissingNode, isCurrentSession],
  );

  const changeNodeType = useCallback(
    (kind: string) => {
      if (readOnlyRef.current || !node || node.type_locked || node.type === kind) return;
      const session = sessionID.current;
      setError("");
      clearMutationErrorState();
      setTypeChangeRecovery(null);
      clearValidationIssues();
      setPendingMutations((count) => count + 1);
      void (async () => {
        try {
          promptEditorRef.current?.flushPendingComposition();
          await promptWriterRef.current?.flush();
          if (!isCurrentSession(session)) return;
          await enqueueEntityWrite(nodeID, async () => {
            if (!isCurrentSession(session) || readOnlyRef.current) return;
            // 在类型切换 IPC 发起前捕获当前重排链，确保切走或关面板后类型切换成功仍中止旧类型排队重排
            const abortNodeReorders = createReorderChainAborterRef.current();
            const changed = await api.nodes.changeNodeType(nodeID, kind);
            abortNodeReorders();
            if (!isCurrentSession(session)) return;
            setNode(changed);
            setModels([]);
            serverDraftRef.current = undefined;
            setServerDraft(undefined);
            await runTypeSwitchRecovery(nodeID, changed.type, true, true, session);
          });
        } catch (cause) {
          if (isCurrentSession(session) && !promptWriterRef.current?.error) {
            reportMutationError(cause, session, () => changeNodeType(kind));
          }
        } finally {
          if (isCurrentSession(session)) {
            setPendingMutations((count) => Math.max(0, count - 1));
          }
        }
      })();
    },
    [
      clearMutationErrorState,
      clearValidationIssues,
      isCurrentSession,
      node,
      nodeID,
      reportMutationError,
      runTypeSwitchRecovery,
    ],
  );

  const retryTypeChangeRecovery = useCallback(() => {
    if (!typeChangeRecovery || readOnlyRef.current) return;
    const session = sessionID.current;
    const { nodeType, reloadModels, reloadDraft } = typeChangeRecovery;
    setError("");
    setPendingMutations((count) => count + 1);
    void enqueueEntityWrite(nodeID, () =>
      runTypeSwitchRecovery(nodeID, nodeType, reloadModels, reloadDraft, session),
    )
      .catch((cause) => reportMutationError(cause, session))
      .finally(() => {
        if (isCurrentSession(session)) {
          setPendingMutations((count) => Math.max(0, count - 1));
        }
      });
  }, [isCurrentSession, nodeID, reportMutationError, runTypeSwitchRecovery, typeChangeRecovery]);

  const referenceActions = useNodeReferenceActions({
    nodeID,
    projectID,
    sessionID,
    isCurrentSession,
    readOnlyRef,
    taskLockedRef,
    submittingValidationRef,
    serverDraftRef,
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
  });
  const { pendingUploads, pendingReorders, reservedUploadKinds } = referenceActions;
  resetUploadTrackingRef.current = referenceActions.resetUploadTracking;
  resetPendingReordersRef.current = referenceActions.resetPendingReorders;
  createReorderChainAborterRef.current = referenceActions.createReorderChainAborter;

  const { keyedDraftReferences, textSlots, mediaSlots } = useMemo(
    () =>
      projectReferenceSlots(serverDraft?.references ?? [], pendingReorders, {
        isTextReference,
        slotKind,
        orderedImageMode,
      }),
    [isTextReference, orderedImageMode, pendingReorders, serverDraft?.references, slotKind],
  );

  const quotaEntries = useMemo(
    () => referenceQuotaEntries(referenceAdmission, reservedUploadKinds),
    [referenceAdmission, reservedUploadKinds],
  );
  const referencedNodeIDs = useMemo(() => {
    const ids = new Set<string>();
    for (const ref of node?.node_references ?? []) {
      if (ref.source_node_id) ids.add(ref.source_node_id);
    }
    for (const slot of serverDraft?.references ?? []) {
      if (slot.kind === "node_reference" && slot.source_node_id) {
        ids.add(slot.source_node_id);
      }
    }
    return [...ids];
  }, [node?.node_references, serverDraft?.references]);

  const generate = useCallback(async () => {
    if (
      submittingRef.current ||
      taskLockedRef.current ||
      promptWriterRef.current?.error ||
      mutationErrorRef.current
    ) {
      return;
    }
    const session = sessionID.current;
    promptEditorRef.current?.flushPendingComposition();
    submittingRef.current = true;
    readOnlyRef.current = true;
    submittingValidationRef.current = false;
    setSubmitting(true);
    setError("");
    setValidationIssues(EMPTY_VALIDATION_ISSUES);
    try {
      const uploadsSucceeded = await referenceActions.waitForPendingUploads();
      if (!isCurrentSession(session)) return;

      try {
        await flushEntityWriter(nodeID);
      } catch (cause) {
        if (!isCurrentSession(session)) return;
        if (!promptWriterRef.current?.error) {
          setError(formatConfigurationError(cause));
        }
        return;
      }
      if (!isCurrentSession(session) || !uploadsSucceeded || mutationErrorRef.current) return;

      submittingValidationRef.current = true;
      const currentDraft = serverDraftRef.current;
      if (!currentDraft) {
        setValidationIssues({
          draftKey: buildValidationKey(
            nodeID,
            undefined,
            promptWriterRef.current?.value ?? EMPTY_PROMPT_TOKENS,
            sources,
          ),
          errors: ["请选择可用的服务商与模型"],
          warnings: [],
        });
        return;
      }
      const promptValue = promptWriterRef.current?.value ?? EMPTY_PROMPT_TOKENS;
      const keyBefore = buildValidationKey(nodeID, currentDraft, promptValue, sources);
      const result = await api.nodes.validateNodeConfig(nodeID, {});
      if (!isCurrentSession(session)) return;
      const keyAfter = buildValidationKey(
        nodeID,
        serverDraftRef.current,
        promptWriterRef.current?.value ?? EMPTY_PROMPT_TOKENS,
        sources,
      );
      if (keyAfter !== keyBefore) return;
      setValidationIssues({
        draftKey: keyAfter,
        errors: result.errors.map((issue) => issue.message),
        warnings: result.warnings.map((issue) => issue.message),
      });
      if (!result.valid) return;
      await api.nodes.submitNodeTask(nodeID);
    } catch (cause) {
      if (!isCurrentSession(session) || closeIfMissingNode(cause)) return;
      setError(formatApiError(cause, "submit"));
    } finally {
      submittingValidationRef.current = false;
      if (isCurrentSession(session)) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  }, [closeIfMissingNode, isCurrentSession, nodeID, referenceActions, sources]);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const dragStart = useCallback(
    (event: DragStartEvent) => {
      if (!readOnly) setActiveSlot(String(event.active.id));
    },
    [readOnly],
  );
  const dragEnd = useCallback(
    (event: DragEndEvent) => {
      setActiveSlot(null);
      if (!readOnly && event.over) {
        referenceActions.reorder(String(event.active.id), String(event.over.id));
      }
    },
    [readOnly, referenceActions],
  );

  const activeSlotValue = useMemo(
    () =>
      activeSlot === null
        ? undefined
        : keyedDraftReferences.find(({ id }) => id === activeSlot)?.slot,
    [activeSlot, keyedDraftReferences],
  );
  const taskActions = useMemo(
    () => (activeTask ? taskAllowedActions(activeTask) : EMPTY_TASK_ACTIONS),
    [activeTask],
  );

  const currentValidationKey = buildValidationKey(nodeID, serverDraft, promptWriter.value, sources);
  const hasPendingWrites = pendingMutations > 0 || pendingUploads > 0;
  const hasDraftFailure = Boolean(promptWriter.error) || Boolean(mutationError);
  const readiness = useMemo(
    () =>
      evaluateDraftReadiness({
        draft: effectiveDraft,
        model,
        mode,
        readOnly,
        submitting,
        hasPendingWrites,
        hasDraftFailure,
        textSlotCount: textSlots.length,
        moreParamKeys: footerParameters.moreGroups.flatMap((group) =>
          group.parameters.map((parameter) => parameter.key),
        ),
        validationIssues,
        currentDraftKey: currentValidationKey,
      }),
    [
      currentValidationKey,
      effectiveDraft,
      footerParameters.moreGroups,
      hasDraftFailure,
      hasPendingWrites,
      mode,
      model,
      readOnly,
      submitting,
      textSlots.length,
      validationIssues,
    ],
  );

  const audio = (node?.type ?? anchor.type) === "audio";
  let onRetryMutation: (() => void) | undefined;
  if (typeChangeRecovery) {
    onRetryMutation = retryTypeChangeRecovery;
  } else if (mutationError && hasRetryableMutation) {
    onRetryMutation = () => mutationRetryRef.current?.();
  }

  return (
    <ConfigurationOptionsProvider>
      <ConfigurationDockShell
        dock={dock}
        nodeID={nodeID}
        audio={audio}
        suspended={suspended}
        readOnly={readOnly}
        isDirty={promptWriter.isDirty}
        isSaving={promptWriter.isSaving || hasPendingWrites}
        hasFailure={hasDraftFailure}
        drawerTransition={drawerTransition}
        layout={layout}
        anchorCenterX={anchor.centerX}
        readOnlyRef={readOnlyRef}
        suspendedRef={suspendedRef}
        sessionID={sessionID}
        isCurrentSession={isCurrentSession}
        pickerOpen={pickerOpen}
        setPickerOpen={setPickerOpen}
        modelPopoverOpen={modelPopoverOpen}
        setModelPopoverOpen={setModelPopoverOpen}
        closeCanvasLayerRef={closeCanvasLayerRef}
        restoreDockFocus={restoreDockFocus}
        onUndo={onUndo}
        addBrowserFile={referenceActions.addBrowserFile}
        addLocalPath={referenceActions.addLocalPath}
        addLocalPathRef={referenceActions.addLocalPathRef}
        setError={setError}
      >
        {({ onOpenProviders }) => (
          <>
            <span id={readinessStatusID} className="sr-only" aria-live="polite">
              {readiness.reason}
            </span>

            <ConfigurationTaskFeedback
              activeTask={activeTask}
              failureTask={failureTask}
              taskActions={taskActions}
              pendingTaskAction={props.pendingTaskAction}
              onTaskAction={props.onTaskAction}
              taskActionError={props.taskActionError}
              taskActionErrorTask={props.taskActionErrorTask}
              onTaskActionErrorDismiss={onTaskActionErrorDismiss}
              onOpenProviders={onOpenProviders}
            />

            <ConfigurationModeRow
              model={model}
              inputMode={serverDraft?.input_mode}
              hasDraft={Boolean(serverDraft)}
              readOnly={readOnly || pendingModelSwitch}
              readiness={readiness}
              changeInputMode={changeInputMode}
              quotaEntries={quotaEntries}
            />

            <ConfigurationReferences
              dropHover={dropHover}
              readOnly={readOnly}
              setDropHover={setDropHover}
              addBrowserFile={referenceActions.addBrowserFile}
              addLocalPath={referenceActions.addLocalPath}
              active={active}
              nodeDeleted={nodeDeleted}
              setError={setError}
              setPickerOpen={setPickerOpen}
              mediaSlots={mediaSlots}
              sensors={sensors}
              dragStart={dragStart}
              dragEnd={dragEnd}
              setActiveSlot={setActiveSlot}
              slotKind={slotKind}
              suspended={suspended}
              roles={roles}
              roleKinds={roleKinds}
              roleMeta={mode?.role_meta}
              sources={sources}
              nameFor={nodeNames.nameFor}
              orderedImageMode={orderedImageMode}
              changeReferenceRole={referenceActions.changeReferenceRole}
              removeReferenceSlot={referenceActions.removeReferenceSlot}
              activeSlotValue={activeSlotValue}
            />

            <ConfigurationPromptWell>
              <ConfigurationTextReferences
                slots={textSlots}
                sources={sources}
                nameFor={nodeNames.nameFor}
                readOnly={readOnly}
                onRemove={referenceActions.removeTextReference}
              />
              <PromptEditor
                ref={promptEditorRef}
                nodeID={nodeID}
                resetKey={`${nodeID}:${promptResetEpoch}`}
                value={promptWriter.value}
                readOnly={readOnly}
                disabled={!serverDraft}
                onChange={editPrompt}
                onBlur={flushPrompt}
              />
            </ConfigurationPromptWell>

            <ConfigurationNotice noticeText={notice} onClose={() => setNotice("")} />
            <ConfigurationWarningStrip warnings={readiness.warnings} />

            <ConfigurationFeedback
              error={error || mutationError}
              saveError={promptWriter.error}
              onRetrySave={() => void promptWriter.retry().catch(() => {})}
              onRetryMutation={onRetryMutation}
              retryMutationLabel={typeChangeRecovery ? "重试加载" : "重试"}
              onDismissError={mutationError ? clearMutationError : undefined}
            />

            <ConfigurationFooter
              audio={audio}
              modelPopoverOpen={modelPopoverOpen}
              setModelPopoverOpen={setModelPopoverOpen}
              readOnly={readOnly}
              parametersReadOnly={readOnly || pendingModelSwitch}
              suspended={suspended}
              modelDisplay={modelDisplay}
              onOpenProviders={onOpenProviders}
              models={models}
              changeModel={changeModel}
              node={node}
              changeNodeType={changeNodeType}
              footerParameters={footerParameters}
              providerID={serverDraft?.provider_id ?? ""}
              modelID={serverDraft?.model_id ?? ""}
              params={serverDraft?.params ?? EMPTY_PARAMS}
              model={model}
              mode={mode}
              parameterStates={readiness.parameterStates}
              readiness={readiness}
              readinessStatusID={readinessStatusID}
              changeParameter={changeParameter}
              generate={generate}
              submitting={submitting}
            />

            <ReferencePicker
              open={pickerOpen}
              suspended={suspended}
              projectID={projectID}
              currentNodeID={nodeID}
              referencedNodeIDs={referencedNodeIDs}
              referenceAdmission={referenceAdmission}
              reservedKinds={reservedUploadKinds}
              resolveCloseFocus={resolvePickerCloseFocus}
              onOpenChange={setPickerOpen}
              onChoose={referenceActions.addAsset}
              onChooseCanvasNode={referenceActions.addCanvasNodeReference}
              onChooseLibraryItem={referenceActions.addLibraryItem}
              onChoosePath={referenceActions.addLocalPath}
            />
          </>
        )}
      </ConfigurationDockShell>
    </ConfigurationOptionsProvider>
  );
}
