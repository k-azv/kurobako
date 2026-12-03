import type { DraftControllerSnapshot } from "@/features/configuration/nodeDraftController";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo } from "react";
import { formatConfigurationError } from "./ConfigurationControls";
import { type PromptEditorHandle } from "./PromptEditor";
import {
  events,
  Generation,
  Nodes,
  type ModelCapabilities,
  type Node,
  type NodeDraft,
} from "@/mygo";
import type { DraftEditOptions, NodeDraftController } from "./nodeDraftController";

interface UseConfigurationDraftActionsOptions {
  active: RefObject<boolean>;
  nodeDeleted: RefObject<boolean>;
  referenceKey: string;
  loadSources: (sourceIDs: string[]) => Promise<void>;
  closeIfMissingNode: (cause: unknown) => boolean;
  setError: Dispatch<SetStateAction<string>>;
  readOnlyRef: RefObject<boolean>;
  setSubmitBlockedByDraftFailure: Dispatch<SetStateAction<boolean>>;
  setValidationIssues: Dispatch<SetStateAction<{ errors: string[]; warnings: string[] }>>;
  controller: NodeDraftController;
  setNotice: Dispatch<SetStateAction<string>>;
  noticeTimer: RefObject<number | undefined>;
  controllerState: DraftControllerSnapshot;
  lastConflictNotice: RefObject<string>;
  handledRefreshEpoch: RefObject<number>;
  enqueueRef: RefObject<(work: () => Promise<void>) => Promise<void>>;
  refreshFromServer: () => Promise<void>;
}

function useConfigurationDraftActions({
  active,
  nodeDeleted,
  referenceKey,
  loadSources,
  closeIfMissingNode,
  setError,
  readOnlyRef,
  setSubmitBlockedByDraftFailure,
  setValidationIssues,
  controller,
  setNotice,
  noticeTimer,
  controllerState,
  lastConflictNotice,
  handledRefreshEpoch,
  enqueueRef,
  refreshFromServer,
}: UseConfigurationDraftActionsOptions) {
  useEffect(() => {
    if (!active.current || nodeDeleted.current) return;
    const ids = [...new Set(referenceKey ? referenceKey.split("|") : [])];
    void loadSources(ids);
  }, [loadSources, referenceKey]);

  const reportDraftEditError = (cause: unknown) => {
    if (!active.current || nodeDeleted.current) {
      return;
    }
    if (closeIfMissingNode(cause)) return;
    setError(formatConfigurationError(cause));
  };

  const runDraftEdit = async (
    plan: (base: NodeDraft) => NodeDraft | Promise<NodeDraft>,
    options: DraftEditOptions = {},
  ): Promise<NodeDraft | undefined> => {
    if (!active.current || nodeDeleted.current || readOnlyRef.current) {
      return undefined;
    }
    setError("");
    setSubmitBlockedByDraftFailure(false);
    setValidationIssues({ errors: [], warnings: [] });
    return controller.enqueueDraftEdit(plan, options);
  };

  const editPrompt = (nextPrompt: string) => {
    const value = controller.effectiveDraft();
    if (!value || value.prompt === nextPrompt || nodeDeleted.current || readOnlyRef.current) {
      return;
    }
    const next = { ...value, prompt: nextPrompt };
    if (active.current) {
      setError("");
      setSubmitBlockedByDraftFailure(false);
      setValidationIssues({ errors: [], warnings: [] });
    }
    // 浮舱卸载时子组件 PromptEditor 仍可能同步刷出刚确认的组合文本，控制器跨卸载存活须照常写入
    controller.editDraft(next, false);
  };

  const undo = async () => {
    if (readOnlyRef.current) return;
    setError("");
    setSubmitBlockedByDraftFailure(false);
    try {
      const result = await controller.undoDockEdit();
      if (result.error && controller.snapshot.failedUndoError !== result.error) {
        setError(result.error);
      } else if (result.undone) {
        setValidationIssues({ errors: [], warnings: [] });
      }
    } catch (cause) {
      setError(formatConfigurationError(cause));
    }
  };

  const showNotice = (value: string) => {
    setNotice(value);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(""), 2600);
  };

  useEffect(() => {
    if (!controllerState.hasFailure) {
      setSubmitBlockedByDraftFailure(false);
    }
    if (
      controllerState.conflictNotice &&
      controllerState.conflictNotice !== lastConflictNotice.current
    ) {
      lastConflictNotice.current = controllerState.conflictNotice;
      showNotice(controllerState.conflictNotice);
    }
    if (handledRefreshEpoch.current !== controllerState.refreshEpoch && controller.canRefresh()) {
      handledRefreshEpoch.current = controllerState.refreshEpoch;
      setValidationIssues({ errors: [], warnings: [] });
      void enqueueRef.current(refreshFromServer).catch(() => {});
    }
  }, [controller, controllerState, refreshFromServer]);
  return { runDraftEdit, reportDraftEditError, undo, editPrompt };
}

interface UseConfigurationRefreshOptions {
  controller: NodeDraftController;
  nodeID: string;
  active: RefObject<boolean>;
  nodeDeleted: RefObject<boolean>;
  setNode: Dispatch<SetStateAction<Node | undefined>>;
  setModels: Dispatch<SetStateAction<ModelCapabilities[]>>;
  setDraftReady: (ready: boolean) => void;
  setValidationIssues: Dispatch<SetStateAction<{ errors: string[]; warnings: string[] }>>;
  loadSources: (sourceIDs: string[]) => Promise<void>;
  referenceKey: string;
  closeDeletedNode: () => void;
  deletedSources: RefObject<Set<string>>;
  setSources: Dispatch<SetStateAction<Record<string, Node>>>;
  enqueueRef: RefObject<(work: () => Promise<void>) => Promise<void>>;
  closeIfMissingNode: (cause: unknown) => boolean;
  setError: Dispatch<SetStateAction<string>>;
}

function useConfigurationRefresh({
  controller,
  nodeID,
  active,
  nodeDeleted,
  setNode,
  setModels,
  setDraftReady,
  setValidationIssues,
  loadSources,
  referenceKey,
  closeDeletedNode,
  deletedSources,
  setSources,
  enqueueRef,
  closeIfMissingNode,
  setError,
}: UseConfigurationRefreshOptions) {
  const refreshFromServer = useCallback(async () => {
    if (!controller.canRefresh()) {
      controller.deferRefresh();
      return;
    }
    const token = controller.captureRefreshToken();
    const [nodeRecord, latest] = await Promise.all([
      Nodes.getNode(nodeID),
      Nodes.getNodeDraft(nodeID),
    ]);
    if (!active.current || nodeDeleted.current) return;
    const available = await Generation.listModels(nodeRecord.type);
    if (!active.current || nodeDeleted.current) return;
    if (!controller.syncFromServer(latest, token)) {
      controller.scheduleRefreshRetry(token);
      return;
    }
    setNode(nodeRecord);
    setModels(available);
    setDraftReady(true);
    setValidationIssues({ errors: [], warnings: [] });
    await loadSources(
      latest.references
        .filter((slot) => slot.kind === "node_reference")
        .map((slot) => slot.source_node_id),
    );
  }, [controller, loadSources, nodeID, setDraftReady]);

  useEffect(() => {
    const sourceIDs = new Set(referenceKey ? referenceKey.split("|") : []);
    return events.resourceChanged.on((change) => {
      if (!active.current || nodeDeleted.current) return;
      if (change.resource === "node" && change.kind === "deleted" && change.id === nodeID) {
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
            setError(formatConfigurationError(cause));
          }
        })
        .catch(() => {});
    });
  }, [closeDeletedNode, closeIfMissingNode, controller, nodeID, referenceKey, refreshFromServer]);
  return { refreshFromServer };
}

interface UseConfigurationLoadOptions {
  setDraftReady: (ready: boolean) => void;
  controller: NodeDraftController;
  nodeID: string;
  active: RefObject<boolean>;
  nodeDeleted: RefObject<boolean>;
  setNode: Dispatch<SetStateAction<Node | undefined>>;
  setModels: Dispatch<SetStateAction<ModelCapabilities[]>>;
  setError: Dispatch<SetStateAction<string>>;
  deletedSources: RefObject<Set<string>>;
  setSources: Dispatch<SetStateAction<Record<string, Node>>>;
  draft: NodeDraft | undefined;
  closeIfMissingNode: (cause: unknown) => boolean;
  suspendedRef: RefObject<boolean>;
  dock: RefObject<HTMLElement | null>;
  suspended: boolean;
  setPickerOpen: Dispatch<SetStateAction<boolean>>;
  setDropHover: Dispatch<SetStateAction<boolean>>;
  setActiveSlot: Dispatch<SetStateAction<string | null>>;
  resumedFromSuspension: RefObject<boolean>;
  readOnly: boolean;
  setModelPopoverOpen: Dispatch<SetStateAction<boolean>>;
  registerPromptEditorFlush: ((flush: (() => void) | null) => void) | undefined;
  promptEditorRef: RefObject<PromptEditorHandle | null>;
}

function useConfigurationLoad({
  setDraftReady,
  controller,
  nodeID,
  active,
  nodeDeleted,
  setNode,
  setModels,
  setError,
  deletedSources,
  setSources,
  draft,
  closeIfMissingNode,
  suspendedRef,
  dock,
  suspended,
  setPickerOpen,
  setDropHover,
  setActiveSlot,
  resumedFromSuspension,
  readOnly,
  setModelPopoverOpen,
  registerPromptEditorFlush,
  promptEditorRef,
}: UseConfigurationLoadOptions) {
  const load = useCallback(async () => {
    const token = controller.captureRefreshToken();
    const [nodeRecord, draftValue] = await Promise.all([
      Nodes.getNode(nodeID),
      Nodes.getNodeDraft(nodeID),
    ]);
    if (!active.current || nodeDeleted.current) return;
    const available = await Generation.listModels(nodeRecord.type);
    if (!active.current || nodeDeleted.current) return;
    const initialized = controller.initialize(draftValue, token);
    if (!initialized) {
      controller.scheduleRefreshRetry(token);
    }
    setNode(nodeRecord);
    setModels(available);
    setDraftReady(true);
    setError("");
  }, [controller, nodeID, setDraftReady]);

  const loadSources = useCallback(async (sourceIDs: string[]) => {
    if (!active.current || nodeDeleted.current) return;
    const liveIDs = sourceIDs.filter((sourceID) => !deletedSources.current.has(sourceID));
    if (!liveIDs.length) {
      setSources({});
      return;
    }
    const settled = await Promise.allSettled(liveIDs.map((sourceID) => Nodes.getNode(sourceID)));
    if (!active.current || nodeDeleted.current) return;
    const records = settled.flatMap((result) =>
      result.status === "fulfilled" && !deletedSources.current.has(result.value.id)
        ? [result.value]
        : [],
    );
    setSources(Object.fromEntries(records.map((record) => [record.id, record])));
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
      setError(formatConfigurationError(cause));
    });
    return () => {
      active.current = false;
    };
  }, [closeIfMissingNode, load]);

  useConfigurationFocus({
    suspendedRef,
    dock,
    suspended,
    setPickerOpen,
    setDropHover,
    setActiveSlot,
    resumedFromSuspension,
  });

  useEffect(() => {
    if (!readOnly) return;
    setPickerOpen(false);
    setModelPopoverOpen(false);
    setActiveSlot(null);
    setDropHover(false);
  }, [readOnly]);

  useEffect(() => {
    if (!registerPromptEditorFlush) return;
    registerPromptEditorFlush(() => promptEditorRef.current?.flushPendingComposition());
    return () => registerPromptEditorFlush(null);
  }, [registerPromptEditorFlush]);
  return { loadSources, referenceKey };
}

interface UseDraftPanelEditingInput {
  setDraftReady: (ready: boolean) => void;
  controller: NodeDraftController;
  nodeID: string;
  active: RefObject<boolean>;
  nodeDeleted: RefObject<boolean>;
  setNode: Dispatch<SetStateAction<Node | undefined>>;
  setModels: Dispatch<SetStateAction<ModelCapabilities[]>>;
  setError: Dispatch<SetStateAction<string>>;
  deletedSources: RefObject<Set<string>>;
  setSources: Dispatch<SetStateAction<Record<string, Node>>>;
  draft: NodeDraft | undefined;
  closeIfMissingNode: (cause: unknown) => boolean;
  suspendedRef: RefObject<boolean>;
  dock: RefObject<HTMLElement | null>;
  suspended: boolean;
  setPickerOpen: Dispatch<SetStateAction<boolean>>;
  setDropHover: Dispatch<SetStateAction<boolean>>;
  setActiveSlot: Dispatch<SetStateAction<string | null>>;
  resumedFromSuspension: RefObject<boolean>;
  readOnly: boolean;
  setModelPopoverOpen: Dispatch<SetStateAction<boolean>>;
  registerPromptEditorFlush: ((flush: (() => void) | null) => void) | undefined;
  promptEditorRef: RefObject<PromptEditorHandle | null>;
  setValidationIssues: Dispatch<SetStateAction<{ errors: string[]; warnings: string[] }>>;
  closeDeletedNode: () => void;
  enqueueRef: RefObject<(work: () => Promise<void>) => Promise<void>>;
  readOnlyRef: RefObject<boolean>;
  setSubmitBlockedByDraftFailure: Dispatch<SetStateAction<boolean>>;
  setNotice: Dispatch<SetStateAction<string>>;
  noticeTimer: RefObject<number | undefined>;
  controllerState: DraftControllerSnapshot;
  lastConflictNotice: RefObject<string>;
  handledRefreshEpoch: RefObject<number>;
}

export function useDraftPanelEditing(context: UseDraftPanelEditingInput): {
  runDraftEdit: (
    plan: (base: NodeDraft) => NodeDraft | Promise<NodeDraft>,
    options?: DraftEditOptions,
  ) => Promise<NodeDraft | undefined>;
  reportDraftEditError: (cause: unknown) => void;
  undo: () => Promise<void>;
  editPrompt: (nextPrompt: string) => void;
} {
  const { loadSources, referenceKey } = useConfigurationLoad(context);

  const { refreshFromServer } = useConfigurationRefresh({
    ...context,
    loadSources,
    referenceKey,
  });

  const { runDraftEdit, reportDraftEditError, undo, editPrompt } = useConfigurationDraftActions({
    ...context,
    referenceKey,
    loadSources,
    refreshFromServer,
  });
  return { runDraftEdit, reportDraftEditError, undo, editPrompt };
}

interface UseConfigurationFocusOptions {
  suspendedRef: RefObject<boolean>;
  dock: RefObject<HTMLElement | null>;
  suspended: boolean;
  setPickerOpen: Dispatch<SetStateAction<boolean>>;
  setDropHover: Dispatch<SetStateAction<boolean>>;
  setActiveSlot: Dispatch<SetStateAction<string | null>>;
  resumedFromSuspension: RefObject<boolean>;
}

function useConfigurationFocus({
  suspendedRef,
  dock,
  suspended,
  setPickerOpen,
  setDropHover,
  setActiveSlot,
  resumedFromSuspension,
}: UseConfigurationFocusOptions) {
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
}
