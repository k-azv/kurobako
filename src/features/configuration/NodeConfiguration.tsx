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
  type AssetItem,
  type ModelCapabilities,
  type Node,
  type NodeDraft,
  type ReferenceSlot,
  type TaskSummary,
} from "@/api/client";
import { subscribeResourceChanges } from "@/api/events";
import { enqueueEntityWrite, useEntityWriter } from "@/api/useEntityWriter";
import { NodeNameContext } from "@/components/shared/NodeNameControl";
import { isMissingNode } from "@/lib/errorMessages";
import { inputModeLabel } from "@/lib/presetCatalog";
import { taskAllowedActions, type TaskAction, type TaskActionFailure } from "@/lib/taskState";
import {
  ConfigurationOptionsProvider,
  formatConfigurationError,
  getCachedModels,
  loadModelsCached,
} from "./ConfigurationControls";
import { ConfigurationFooter } from "./configurationFooter";
import {
  ConfigurationDockShell,
  ConfigurationFeedback,
  ConfigurationModeRow,
  ConfigurationNotice,
  ConfigurationTaskFeedback,
  ConfigurationTextReferences,
  ConfigurationWarningStrip,
  isMediaKind,
} from "./configurationPanelView";
import {
  ConfigurationReferences,
  createDraftReferenceSlotTracker,
  importReferenceLocalPath,
  isReferenceAdmissionRejectionError,
  uploadReferenceBrowserFile,
  type DraftReferenceSlotTracker,
  type KeyedReferenceSlot,
  type ReferenceSlotEditCommand,
} from "./configurationReferences";
import {
  buildValidationKey,
  collectReferencedAssetKey,
  configurationLayout,
  evaluateDraftReadiness,
  formatModelDisplay,
  matchesDraftModel,
  partitionFooterParametersForViewport,
  referenceKindRejection,
  referenceQuotaEntries,
  referenceRoleSlots,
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

const EMPTY_PARAMS: Record<string, string> = {};
const EMPTY_ROLE_KINDS: Record<string, string[]> = {};
const EMPTY_ROLES: string[] = [];
const EMPTY_TASK_ACTIONS: TaskAction[] = [];
const EMPTY_VALIDATION_ISSUES: ValidationIssues = { draftKey: "", errors: [], warnings: [] };

function ignoreTaskActionErrorDismiss(): void {}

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

export function NodeConfiguration(props: NodeConfigurationProps): ReactElement {
  const {
    nodeID,
    projectID,
    anchor,
    suspended,
    activeTask,
    failureTask,
    enqueue,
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
  const deletedSources = useRef(new Set<string>());
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const providerFocusFrame = useRef<number | null>(null);
  const enqueueRef = useRef(enqueue);
  const closeRef = useRef(close);
  const closeCanvasLayerRef = useRef(closeCanvasLayer);
  const suspendedRef = useRef(suspended);
  const submittingRef = useRef(false);
  const resumedFromSuspension = useRef(false);
  const previousAnchorBounds = useRef({
    bottom: anchor.bottom,
    drawerBottom: anchor.drawerBottom,
  });
  enqueueRef.current = enqueue;
  closeRef.current = close;
  closeCanvasLayerRef.current = closeCanvasLayer;
  suspendedRef.current = suspended;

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
  const [notice, setNotice] = useState("");
  const [validationIssues, setValidationIssues] =
    useState<ValidationIssues>(EMPTY_VALIDATION_ISSUES);
  const [drawerTransition, setDrawerTransition] = useState(false);
  const [dropHover, setDropHover] = useState(false);
  const [activeSlot, setActiveSlot] = useState<string | null>(null);
  const [slotTracker, setSlotTracker] = useState(() => createDraftReferenceSlotTracker());
  const [submitting, setSubmitting] = useState(false);
  const [pendingMutations, setPendingMutations] = useState(0);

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
    setNotice("");
    setValidationIssues(EMPTY_VALIDATION_ISSUES);
    setDrawerTransition(false);
    setDropHover(false);
    setActiveSlot(null);
    setSubmitting(false);
    setPendingMutations(0);
    setSlotTracker(createDraftReferenceSlotTracker());
  }

  const readOnly = Boolean(activeTask) || submitting;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly || submittingRef.current;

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

  const writePrompt = useCallback(async (targetNodeID: string, prompt: string): Promise<string> => {
    const saved = await api.nodes.updateNodeConfig(targetNodeID, { prompt });
    if (active.current && !nodeDeleted.current && activeNodeIDRef.current === targetNodeID) {
      setServerDraft(saved);
    }
    return saved.prompt;
  }, []);

  const formatWriterError = useCallback(
    (cause: unknown) => formatApiError(cause, "configuration", "节点草稿保存失败"),
    [],
  );

  const promptWriter = useEntityWriter({
    entityID: nodeID,
    serverValue: serverDraft?.prompt ?? "",
    write: writePrompt,
    debounceMs: 300,
    formatError: formatWriterError,
  });

  const promptWriterRef = useRef(promptWriter);
  promptWriterRef.current = promptWriter;

  const applyServerDraft = useCallback((nextDraft: NodeDraft, allowPromptReset: boolean) => {
    const previousPrompt = serverDraftRef.current?.prompt;
    serverDraftRef.current = nextDraft;
    setServerDraft(nextDraft);
    if (
      allowPromptReset &&
      !promptWriterRef.current.isDirty &&
      previousPrompt !== undefined &&
      previousPrompt !== nextDraft.prompt
    ) {
      setPromptResetEpoch((epoch) => epoch + 1);
    }
  }, []);

  const loadSources = useCallback(
    async (sourceIDs: string[], session: number) => {
      if (!isCurrentSession(session)) return;
      const liveIDs = sourceIDs.filter((sourceID) => !deletedSources.current.has(sourceID));
      if (!liveIDs.length) {
        setSources((current) => (Object.keys(current).length ? {} : current));
        return;
      }
      const settled = await Promise.allSettled(
        liveIDs.map((sourceID) => api.nodes.getNode(sourceID)),
      );
      if (!isCurrentSession(session)) return;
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
    nodeDeleted.current = false;
    deletedSources.current.clear();
    submittingRef.current = false;
    previousAnchorBounds.current = {
      bottom: anchor.bottom,
      drawerBottom: anchor.drawerBottom,
    };
    if (noticeTimer.current) {
      clearTimeout(noticeTimer.current);
      noticeTimer.current = undefined;
    }
    return () => {
      promptEditorRef.current?.flushPendingComposition();
      void promptWriterRef.current.flush().catch(() => {});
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
      void promptWriterRef.current.flush().catch(() => {});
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
      void promptWriterRef.current.flush().catch(() => {});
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

  useEffect(
    () => () => {
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
      if (providerFocusFrame.current !== null) cancelAnimationFrame(providerFocusFrame.current);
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
      void enqueueRef
        .current(async () => {
          try {
            await loadNodeAndDraft(session, forceModels, true);
          } catch (cause) {
            if (!isCurrentSession(session) || closeIfMissingNode(cause)) return;
            setError(formatConfigurationError(cause));
          }
        })
        .catch(() => {});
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
  const layout = useMemo(
    () => configurationLayout(anchor),
    [anchor.bottom, anchor.centerX, anchor.drawerBottom, anchor.y],
  );
  const footerParameters = useMemo(
    () =>
      model && mode
        ? partitionFooterParametersForViewport(model, mode, window.innerWidth)
        : { inlineParams: [], moreGroups: [] },
    [mode, model],
  );
  const modelDisplay = useMemo(() => formatModelDisplay(serverDraft, model), [model, serverDraft]);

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

  const { keyedDraftReferences, textSlots, mediaSlots, imageSlots } = useMemo(
    () =>
      partitionKeyedSlots(
        slotTracker.resolve(serverDraft?.references ?? []),
        isTextReference,
        slotKind,
      ),
    [isTextReference, serverDraft?.references, slotKind, slotTracker],
  );

  const roleKinds = mode?.roles ?? EMPTY_ROLE_KINDS;
  const roles = useMemo(() => (mode?.roles ? Object.keys(mode.roles) : EMPTY_ROLES), [mode?.roles]);
  const orderedImageMode = Boolean(serverDraft?.ordered_image_mode);
  const referenceAdmission = serverDraft?.reference_admission;
  const resolvedRoleSlots = useMemo(
    () =>
      referenceRoleSlots(
        mode,
        mediaSlots.map(({ slot }) => ({ role: slot.role, kind: slotKind(slot) })),
      ),
    [mediaSlots, mode, slotKind],
  );
  const quotaEntries = useMemo(
    () => referenceQuotaEntries(referenceAdmission),
    [referenceAdmission],
  );
  const modeLabel = mode?.label || inputModeLabel(serverDraft?.input_mode ?? "");

  const restoreDockFocus = useCallback(() => {
    if (providerFocusFrame.current !== null) cancelAnimationFrame(providerFocusFrame.current);
    providerFocusFrame.current = requestAnimationFrame(() => {
      providerFocusFrame.current = null;
      if (active.current && !nodeDeleted.current && !suspendedRef.current) {
        dock.current?.focus({ preventScroll: true });
      }
    });
  }, []);

  const reportError = useCallback(
    (cause: unknown, expectedSession: number) => {
      if (!isCurrentSession(expectedSession) || closeIfMissingNode(cause)) return;
      setError(formatConfigurationError(cause));
    },
    [closeIfMissingNode, isCurrentSession],
  );

  const runConfigMutation = useCallback(
    async (
      mutation: (currentNodeID: string) => Promise<NodeDraft>,
      expectedSession: number,
    ): Promise<NodeDraft | undefined> => {
      if (!isCurrentSession(expectedSession) || readOnlyRef.current) return undefined;
      setError("");
      clearValidationIssues();
      const targetNodeID = nodeID;
      setPendingMutations((count) => count + 1);
      try {
        const saved = await enqueueEntityWrite(targetNodeID, () => mutation(targetNodeID));
        if (!isCurrentSession(expectedSession)) return saved;
        applyServerDraft(saved, false);
        return saved;
      } finally {
        if (isCurrentSession(expectedSession)) {
          setPendingMutations((count) => Math.max(0, count - 1));
        }
      }
    },
    [applyServerDraft, clearValidationIssues, isCurrentSession, nodeID],
  );

  const editPrompt = useCallback(
    (nextPrompt: string) => {
      if (!serverDraftRef.current || nodeDeleted.current || readOnly) return;
      if (promptWriterRef.current.value === nextPrompt) return;
      if (active.current) {
        setError("");
        clearValidationIssues();
      }
      promptWriterRef.current.onChange(nextPrompt);
    },
    [clearValidationIssues, readOnly],
  );

  const flushPrompt = useCallback(() => {
    promptWriterRef.current.onBlur();
  }, []);

  const changeModel = useCallback(
    (providerID: string, modelID: string) => {
      const session = sessionID.current;
      const nextModel = models.find(
        (candidate) => candidate.provider_id === providerID && candidate.id === modelID,
      );
      if (!serverDraftRef.current || !nextModel || readOnlyRef.current) return;
      void runConfigMutation(
        (targetNodeID) =>
          api.nodes.updateNodeConfig(targetNodeID, {
            provider_id: providerID,
            model_id: modelID,
          }),
        session,
      ).catch((cause) => reportError(cause, session));
    },
    [models, reportError, runConfigMutation],
  );

  const changeInputMode = useCallback(
    (nextModeID: string) => {
      const session = sessionID.current;
      if (!serverDraftRef.current || !model || readOnlyRef.current) return;
      void runConfigMutation(
        (targetNodeID) => api.nodes.updateNodeConfig(targetNodeID, { input_mode: nextModeID }),
        session,
      ).catch((cause) => reportError(cause, session));
    },
    [model, reportError, runConfigMutation],
  );

  const changeParameter = useCallback(
    (key: string, value: string) => {
      const session = sessionID.current;
      if (!serverDraftRef.current || readOnlyRef.current) return;
      void runConfigMutation(
        (targetNodeID) => api.nodes.updateNodeConfig(targetNodeID, { params: { [key]: value } }),
        session,
      ).catch((cause) => reportError(cause, session));
    },
    [reportError, runConfigMutation],
  );

  const changeNodeType = useCallback(
    (kind: string) => {
      if (readOnlyRef.current || !node || node.type_locked || node.type === kind) return;
      const session = sessionID.current;
      void enqueueRef
        .current(async () => {
          try {
            promptEditorRef.current?.flushPendingComposition();
            await promptWriterRef.current.flush();
            if (!isCurrentSession(session)) return;
            const changed = await api.nodes.changeNodeType(nodeID, kind);
            if (!isCurrentSession(session)) return;
            setNode(changed);
            setModels([]);
            setServerDraft(undefined);
            const [available, nextDraft] = await Promise.all([
              loadModelsCached(changed.type),
              api.nodes.getNodeDraft(nodeID),
            ]);
            if (!isCurrentSession(session)) return;
            setModels(available);
            applyServerDraft(nextDraft, true);
            setError("");
          } catch (cause) {
            reportError(cause, session);
          }
        })
        .catch(() => {});
    },
    [applyServerDraft, isCurrentSession, node, nodeID, reportError],
  );

  const dispatchSlotEdit = useCallback(
    async (command: ReferenceSlotEditCommand) => {
      const session = sessionID.current;
      const currentDraft = serverDraftRef.current;
      if (!isCurrentSession(session) || readOnlyRef.current || !currentDraft) return;
      if (!slotTracker.canApply(currentDraft, command, isTextReference)) return;
      setError("");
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
        if (plannedEntries) {
          slotTracker.sync(saved, plannedEntries.nextEntries, saved);
        }
      } catch (cause) {
        reportError(cause, session);
      } finally {
        if (isCurrentSession(session)) {
          setPendingMutations((count) => Math.max(0, count - 1));
        }
      }
    },
    [
      applyServerDraft,
      clearValidationIssues,
      isCurrentSession,
      isTextReference,
      nodeID,
      reportError,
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
      const rejection = referenceKindRejection(currentDraft?.reference_admission, asset.kind);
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
    [isCurrentSession, runConfigMutation, sourceTypes],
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
      );
      if (rejection) throw new Error(rejection);
      await runConfigMutation(async (targetNodeID) => {
        const latest = await api.nodes.getNodeDraft(targetNodeID);
        const assessment = await api.nodes.assessDraftReferenceAdmission(targetNodeID, {
          draft: latest,
          source_types: sourceTypes,
          kind: item.kind,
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
    [runConfigMutation, sourceTypes],
  );

  const addBrowserFile = useCallback(
    async (file: File) => {
      if (readOnlyRef.current) return;
      const session = sessionID.current;
      const currentDraft = serverDraftRef.current;
      if (!currentDraft) return;
      try {
        const saved = await uploadReferenceBrowserFile(
          {
            projectID,
            nodeID,
            draft: currentDraft,
            sourceTypes,
            isStillWritable: () => !nodeDeleted.current && !readOnlyRef.current,
          },
          file,
        );
        if (saved && isCurrentSession(session)) {
          applyServerDraft(saved, false);
          setError("");
        }
      } catch (cause) {
        if (!isCurrentSession(session)) return;
        if (isReferenceAdmissionRejectionError(cause)) {
          setNotice(cause instanceof Error ? cause.message : "当前输入模式不接受该媒体类型");
        } else {
          setError(formatConfigurationError(cause));
        }
      }
    },
    [applyServerDraft, isCurrentSession, nodeID, projectID, sourceTypes],
  );

  const addLocalPath = useCallback(
    async (path: string) => {
      if (readOnlyRef.current) return;
      const session = sessionID.current;
      const currentDraft = serverDraftRef.current;
      if (!currentDraft) return;
      try {
        const saved = await importReferenceLocalPath(
          {
            projectID,
            nodeID,
            draft: currentDraft,
            sourceTypes,
            isStillWritable: () => !nodeDeleted.current && !readOnlyRef.current,
          },
          path,
        );
        if (saved && isCurrentSession(session)) {
          applyServerDraft(saved, false);
          setError("");
        }
      } catch (cause) {
        if (!isCurrentSession(session)) return;
        if (isReferenceAdmissionRejectionError(cause)) {
          setNotice(cause instanceof Error ? cause.message : "当前输入模式不接受该媒体类型");
          return;
        }
        throw cause;
      }
    },
    [applyServerDraft, isCurrentSession, nodeID, projectID, sourceTypes],
  );

  const addLocalPathRef = useRef(addLocalPath);
  addLocalPathRef.current = addLocalPath;

  const generate = useCallback(async () => {
    if (submittingRef.current || activeTask || promptWriterRef.current.error) return;
    const session = sessionID.current;
    promptEditorRef.current?.flushPendingComposition();
    submittingRef.current = true;
    readOnlyRef.current = true;
    setSubmitting(true);
    setError("");
    setValidationIssues(EMPTY_VALIDATION_ISSUES);
    try {
      try {
        await promptWriterRef.current.flush();
      } catch (cause) {
        if (!isCurrentSession(session)) return;
        if (!promptWriterRef.current.error) {
          setError(formatConfigurationError(cause));
        }
        return;
      }
      if (!isCurrentSession(session)) return;
      const currentDraft = serverDraftRef.current;
      if (!currentDraft) {
        setValidationIssues({
          draftKey: buildValidationKey(nodeID, undefined, promptWriterRef.current.value, sources),
          errors: ["请选择可用的服务商与模型"],
          warnings: [],
        });
        return;
      }
      const keyBefore = buildValidationKey(
        nodeID,
        currentDraft,
        promptWriterRef.current.value,
        sources,
      );
      const result = await api.nodes.validateNodeConfig(nodeID, {});
      if (!isCurrentSession(session)) return;
      const keyAfter = buildValidationKey(
        nodeID,
        serverDraftRef.current,
        promptWriterRef.current.value,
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
      if (isCurrentSession(session)) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  }, [activeTask, closeIfMissingNode, isCurrentSession, nodeID, sources]);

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
        reorder(String(event.active.id), String(event.over.id));
      }
    },
    [readOnly, reorder],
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
  const readiness = useMemo(
    () =>
      evaluateDraftReadiness({
        draft: effectiveDraft,
        model,
        mode,
        readOnly,
        submitting,
        hasDraftFailure: Boolean(promptWriter.error),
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
      mode,
      model,
      promptWriter.error,
      readOnly,
      submitting,
      textSlots.length,
      validationIssues,
    ],
  );

  const targetNodeName = nodeNames.nameFor(nodeID) ?? node?.name ?? "";
  const audio = (node?.type ?? anchor.type) === "audio";

  return (
    <ConfigurationOptionsProvider>
      <ConfigurationDockShell
        dock={dock}
        nodeID={nodeID}
        audio={audio}
        suspended={suspended}
        readOnly={readOnly}
        isDirty={promptWriter.isDirty}
        isSaving={promptWriter.isSaving || pendingMutations > 0}
        hasFailure={Boolean(promptWriter.error)}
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
        addBrowserFile={addBrowserFile}
        addLocalPath={addLocalPath}
        addLocalPathRef={addLocalPathRef}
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
              nodeID={nodeID}
              nodeName={targetNodeName}
              model={model}
              inputMode={serverDraft?.input_mode}
              hasDraft={Boolean(serverDraft)}
              readOnly={readOnly}
              readiness={readiness}
              changeInputMode={changeInputMode}
              quotaEntries={quotaEntries}
            />

            <ConfigurationReferences
              dropHover={dropHover}
              readOnly={readOnly}
              setDropHover={setDropHover}
              addBrowserFile={addBrowserFile}
              addLocalPath={addLocalPath}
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
              imageSlots={imageSlots}
              roles={roles}
              roleKinds={roleKinds}
              orderedImageMode={orderedImageMode}
              changeReferenceRole={changeReferenceRole}
              removeReferenceSlot={removeReferenceSlot}
              activeSlotValue={activeSlotValue}
            />

            <div className="configuration-prompt-well">
              <ConfigurationTextReferences
                slots={textSlots}
                sources={sources}
                readOnly={readOnly}
                onRemove={removeTextReference}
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
            </div>

            <ConfigurationNotice
              noticeText={notice}
              onClose={() => {
                if (noticeTimer.current) {
                  clearTimeout(noticeTimer.current);
                  noticeTimer.current = undefined;
                }
                setNotice("");
              }}
            />

            <ConfigurationWarningStrip warnings={readiness.warnings} />

            <ConfigurationFeedback
              error={error}
              saveError={promptWriter.error}
              onRetrySave={() => void promptWriter.retry().catch(() => {})}
            />

            <ConfigurationFooter
              modelPopoverOpen={modelPopoverOpen}
              setModelPopoverOpen={setModelPopoverOpen}
              readOnly={readOnly}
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
              targetNodeName={targetNodeName}
              modeLabel={modeLabel}
              referenceAdmission={referenceAdmission}
              referenceRoleSlots={resolvedRoleSlots}
              onOpenChange={setPickerOpen}
              onChoose={addAsset}
              onChooseLibraryItem={addLibraryItem}
              onChoosePath={addLocalPath}
            />
          </>
        )}
      </ConfigurationDockShell>
    </ConfigurationOptionsProvider>
  );
}
