import type { DraftEditOptions, NodeDraftController } from "./nodeDraftController";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { formatConfigurationError } from "./ConfigurationControls";
import { events, Nodes, type Node, type NodeDraft } from "@/mygo";
import type { NodeKind } from "@/components/nodeKinds";
import { loadModelsCached } from "./configurationOptions";
import type { DraftPanelLifecycleResult, DraftPanelStateResult } from "./configurationPanelState";

export type UseDraftPanelEditingInput = DraftPanelLifecycleResult &
  DraftPanelStateResult & {
    controller: NodeDraftController;
    nodeID: string;
    anchorType: NodeKind;
    suspended: boolean;
    registerPromptEditorFlush: ((flush: (() => void) | null) => void) | undefined;
  };

function collectReferencedAssetKey(
  node: Node | undefined,
  draft: NodeDraft | undefined,
  sources: Record<string, Node>,
): string {
  const ids = new Set<string>();
  if (node?.current_asset_id) ids.add(node.current_asset_id);
  for (const slot of draft?.references ?? []) {
    if (slot.asset_id) ids.add(slot.asset_id);
  }
  for (const source of Object.values(sources)) {
    if (source.current_asset_id) ids.add(source.current_asset_id);
  }
  return [...ids].sort().join("|");
}

function shouldRefreshForChange(
  change: { resource: string; kind?: string; id?: string },
  nodeID: string,
  sourceIDs: Set<string>,
  assetIDs: Set<string>,
): boolean {
  if (change.resource !== "node" && change.resource !== "asset" && change.resource !== "provider") {
    return false;
  }
  if (change.resource === "asset" && change.id && !assetIDs.has(change.id)) {
    return false;
  }
  if (
    change.resource === "node" &&
    change.id &&
    change.id !== nodeID &&
    !sourceIDs.has(change.id)
  ) {
    return false;
  }
  return true;
}

function useDraftControllerSync(
  context: UseDraftPanelEditingInput,
  refreshFromServer: (forceModels?: boolean) => Promise<void>,
) {
  const {
    clearValidationIssues,
    controller,
    controllerState,
    enqueueRef,
    handledRefreshEpoch,
    lastConflictNotice,
    noticeTimer,
    setNotice,
    setSubmitBlockedByDraftFailure,
  } = context;
  useEffect(() => {
    if (!controllerState.hasFailure) setSubmitBlockedByDraftFailure(false);
    if (
      controllerState.conflictNotice &&
      controllerState.conflictNotice !== lastConflictNotice.current
    ) {
      lastConflictNotice.current = controllerState.conflictNotice;
      setNotice(controllerState.conflictNotice);
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
      noticeTimer.current = setTimeout(() => setNotice(""), 2600);
    }
    if (handledRefreshEpoch.current !== controllerState.refreshEpoch && controller.canRefresh()) {
      handledRefreshEpoch.current = controllerState.refreshEpoch;
      clearValidationIssues();
      void enqueueRef.current(() => refreshFromServer()).catch(() => {});
    }
  }, [
    clearValidationIssues,
    controller,
    controllerState,
    enqueueRef,
    handledRefreshEpoch,
    lastConflictNotice,
    noticeTimer,
    refreshFromServer,
    setNotice,
    setSubmitBlockedByDraftFailure,
  ]);
}

function useConfigurationDraftActions(
  context: UseDraftPanelEditingInput,
  referenceKey: string,
  loadSources: (sourceIDs: string[], session: number) => Promise<void>,
  refreshFromServer: (forceModels?: boolean) => Promise<void>,
) {
  const {
    active,
    sessionID,
    isCurrentSession,
    nodeDeleted,
    closeIfMissingNode,
    setError,
    readOnlyRef,
    setSubmitBlockedByDraftFailure,
    clearValidationIssues,
    controller,
  } = context;

  useEffect(() => {
    const session = sessionID.current;
    if (!isCurrentSession(session)) return;
    const ids = [...new Set(referenceKey ? referenceKey.split("|") : [])];
    void loadSources(ids, session);
  }, [isCurrentSession, loadSources, referenceKey, sessionID]);

  const reportDraftEditError = useCallback(
    (cause: unknown, expectedSession?: number) => {
      const alive =
        expectedSession !== undefined
          ? isCurrentSession(expectedSession)
          : active.current && !nodeDeleted.current;
      if (!alive || closeIfMissingNode(cause)) return;
      setError(formatConfigurationError(cause));
    },
    [active, closeIfMissingNode, isCurrentSession, nodeDeleted, setError],
  );

  const runDraftEdit = useCallback(
    async (
      plan: (base: NodeDraft) => NodeDraft | Promise<NodeDraft>,
      options: DraftEditOptions = {},
    ): Promise<NodeDraft | undefined> => {
      if (!active.current || nodeDeleted.current || readOnlyRef.current) return undefined;
      setError("");
      setSubmitBlockedByDraftFailure(false);
      clearValidationIssues();
      return controller.enqueueDraftEdit(plan, options);
    },
    [
      active,
      clearValidationIssues,
      controller,
      nodeDeleted,
      readOnlyRef,
      setError,
      setSubmitBlockedByDraftFailure,
    ],
  );

  const editPrompt = useCallback(
    (nextPrompt: string) => {
      // 捕获当前节点的 readOnly 闭包态，避免切到只读节点时共享 readOnlyRef 提前覆写导致旧节点 IME 刷出被丢弃
      const value = controller.effectiveDraft();
      if (!value || value.prompt === nextPrompt || nodeDeleted.current || context.readOnly) {
        return;
      }
      if (active.current) {
        setError("");
        setSubmitBlockedByDraftFailure(false);
        clearValidationIssues();
      }
      // 浮舱卸载或切换节点时子组件 PromptEditor 仍可能同步刷出刚确认的组合文本，控制器跨卸载存活须照常写入
      controller.editPrompt(nextPrompt);
    },
    [
      active,
      clearValidationIssues,
      context.readOnly,
      controller,
      nodeDeleted,
      setError,
      setSubmitBlockedByDraftFailure,
    ],
  );

  const flushPrompt = useCallback(() => {
    controller.flushDebounced();
  }, [controller]);

  const undo = useCallback(async () => {
    if (readOnlyRef.current) return;
    const session = sessionID.current;
    setError("");
    setSubmitBlockedByDraftFailure(false);
    try {
      const result = await controller.undoDockEdit();
      if (!isCurrentSession(session)) return;
      if (result.error && controller.snapshot.failedUndoError !== result.error) {
        setError(result.error);
      } else if (result.undone) {
        clearValidationIssues();
      }
    } catch (cause) {
      if (isCurrentSession(session)) setError(formatConfigurationError(cause));
    }
  }, [
    clearValidationIssues,
    controller,
    isCurrentSession,
    readOnlyRef,
    sessionID,
    setError,
    setSubmitBlockedByDraftFailure,
  ]);

  useDraftControllerSync(context, refreshFromServer);

  return { runDraftEdit, reportDraftEditError, undo, editPrompt, flushPrompt };
}

function removeDeletedSourceNode(
  deletedSources: UseDraftPanelEditingInput["deletedSources"],
  setSources: UseDraftPanelEditingInput["setSources"],
  deletedID: string,
): void {
  deletedSources.current.add(deletedID);
  setSources((current) => {
    const next = { ...current };
    delete next[deletedID];
    return next;
  });
}

async function fetchConfigurationRefresh(
  context: UseDraftPanelEditingInput,
  loadSources: (sourceIDs: string[], session: number) => Promise<void>,
  forceModels: boolean,
): Promise<void> {
  const {
    anchorType,
    clearValidationIssues,
    controller,
    isCurrentSession,
    nodeID,
    sessionID,
    setDraftReady,
    setModels,
    setNode,
  } = context;
  const session = sessionID.current;
  if (!controller.canRefresh()) {
    controller.deferRefresh();
    return;
  }
  const token = controller.captureRefreshToken();
  const [nodeRecord, latest, initialModels] = await Promise.all([
    Nodes.getNode(nodeID),
    Nodes.getNodeDraft(nodeID),
    loadModelsCached(anchorType, forceModels),
  ]);
  if (!isCurrentSession(session)) return;
  const available =
    nodeRecord.type === anchorType
      ? initialModels
      : await loadModelsCached(nodeRecord.type, forceModels);
  if (!isCurrentSession(session)) return;
  if (!controller.syncFromServer(latest, token)) {
    controller.scheduleRefreshRetry(token);
    return;
  }
  setNode(nodeRecord);
  setModels(available);
  setDraftReady(true);
  clearValidationIssues();
  await loadSources(
    latest.references
      .filter((slot) => slot.kind === "node_reference")
      .map((slot) => slot.source_node_id),
    session,
  );
}

function useConfigurationRefresh(
  context: UseDraftPanelEditingInput,
  referenceKey: string,
  loadSources: (sourceIDs: string[], session: number) => Promise<void>,
) {
  const {
    controller,
    nodeID,
    node,
    draft,
    sources,
    sessionID,
    isCurrentSession,
    closeDeletedNode,
    deletedSources,
    setSources,
    enqueueRef,
    closeIfMissingNode,
    setError,
  } = context;

  const referencedAssetKey = useMemo(
    () => collectReferencedAssetKey(node, draft, sources),
    [draft, node, sources],
  );

  const contextRef = useRef(context);
  contextRef.current = context;
  const refreshFromServer = useCallback(
    (forceModels = false) =>
      fetchConfigurationRefresh(contextRef.current, loadSources, forceModels),
    [loadSources],
  );

  useEffect(() => {
    const session = sessionID.current;
    const sourceIDs = new Set(referenceKey ? referenceKey.split("|") : []);
    const assetIDs = new Set(referencedAssetKey ? referencedAssetKey.split("|") : []);
    return events.resourceChanged.on((change) => {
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
        removeDeletedSourceNode(deletedSources, setSources, change.id);
      }
      if (!controller.canRefresh()) {
        controller.deferRefresh();
        return;
      }
      const forceModels = change.resource === "provider";
      void enqueueRef
        .current(async () => {
          try {
            await refreshFromServer(forceModels);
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
    controller,
    deletedSources,
    enqueueRef,
    isCurrentSession,
    nodeID,
    referenceKey,
    referencedAssetKey,
    refreshFromServer,
    sessionID,
    setError,
    setSources,
  ]);
  return { refreshFromServer };
}

function useConfigurationLoad(context: UseDraftPanelEditingInput) {
  const {
    setDraftReady,
    controller,
    nodeID,
    anchorType,
    active,
    sessionID,
    isCurrentSession,
    setNode,
    setModels,
    setError,
    deletedSources,
    setSources,
    draft,
    closeIfMissingNode,
    readOnly,
    setPickerOpen,
    setDropHover,
    setActiveSlot,
    setModelPopoverOpen,
    registerPromptEditorFlush,
    promptEditorRef,
  } = context;

  const load = useCallback(
    async (session: number) => {
      const token = controller.captureRefreshToken();
      // 利用已知 anchorType 并行请求节点、草稿与模型目录，消除串行等待
      const [nodeRecord, draftValue, initialModels] = await Promise.all([
        Nodes.getNode(nodeID),
        Nodes.getNodeDraft(nodeID),
        loadModelsCached(anchorType),
      ]);
      if (!isCurrentSession(session)) return;
      const available =
        nodeRecord.type === anchorType ? initialModels : await loadModelsCached(nodeRecord.type);
      if (!isCurrentSession(session)) return;
      if (!controller.initialize(draftValue, token)) {
        controller.scheduleRefreshRetry(token);
      }
      setNode(nodeRecord);
      setModels(available);
      setDraftReady(true);
      setError("");
    },
    [anchorType, controller, isCurrentSession, nodeID, setDraftReady, setError, setModels, setNode],
  );

  const loadSources = useCallback(
    async (sourceIDs: string[], session: number) => {
      if (!isCurrentSession(session)) return;
      const liveIDs = sourceIDs.filter((sourceID) => !deletedSources.current.has(sourceID));
      if (!liveIDs.length) {
        setSources((current) => (Object.keys(current).length ? {} : current));
        return;
      }
      const settled = await Promise.allSettled(liveIDs.map((sourceID) => Nodes.getNode(sourceID)));
      if (!isCurrentSession(session)) return;
      const records = settled.flatMap((result) =>
        result.status === "fulfilled" && !deletedSources.current.has(result.value.id)
          ? [result.value]
          : [],
      );
      setSources(Object.fromEntries(records.map((record) => [record.id, record])));
    },
    [deletedSources, isCurrentSession, setSources],
  );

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
    const session = sessionID.current;
    void load(session).catch((cause) => {
      if (!isCurrentSession(session) || closeIfMissingNode(cause)) return;
      setError(formatConfigurationError(cause));
    });
    return () => {
      active.current = false;
    };
  }, [active, closeIfMissingNode, isCurrentSession, load, sessionID, setError]);

  useConfigurationFocus(context);

  useEffect(() => {
    if (!readOnly) return;
    setPickerOpen(false);
    setModelPopoverOpen(false);
    setActiveSlot(null);
    setDropHover(false);
  }, [readOnly, setActiveSlot, setDropHover, setModelPopoverOpen, setPickerOpen]);

  useEffect(() => {
    if (!registerPromptEditorFlush) return;
    registerPromptEditorFlush(() => {
      promptEditorRef.current?.flushPendingComposition();
      controller.flushDebounced();
    });
    return () => registerPromptEditorFlush(null);
  }, [controller, promptEditorRef, registerPromptEditorFlush]);

  return { loadSources, referenceKey };
}

export function useDraftPanelEditing(context: UseDraftPanelEditingInput): {
  runDraftEdit: (
    plan: (base: NodeDraft) => NodeDraft | Promise<NodeDraft>,
    options?: DraftEditOptions,
  ) => Promise<NodeDraft | undefined>;
  reportDraftEditError: (cause: unknown, expectedSession?: number) => void;
  undo: () => Promise<void>;
  editPrompt: (nextPrompt: string) => void;
  flushPrompt: () => void;
} {
  const { loadSources, referenceKey } = useConfigurationLoad(context);
  const { refreshFromServer } = useConfigurationRefresh(context, referenceKey, loadSources);
  return useConfigurationDraftActions(context, referenceKey, loadSources, refreshFromServer);
}

function useConfigurationFocus({
  nodeID,
  suspendedRef,
  dock,
  suspended,
  setPickerOpen,
  setDropHover,
  setActiveSlot,
  resumedFromSuspension,
}: UseDraftPanelEditingInput) {
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (!suspendedRef.current) {
        dock.current?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [dock, nodeID, suspendedRef]);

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
  }, [
    dock,
    resumedFromSuspension,
    setActiveSlot,
    setDropHover,
    setPickerOpen,
    suspended,
    suspendedRef,
  ]);
}
