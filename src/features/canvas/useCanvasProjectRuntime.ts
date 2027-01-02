import { useCallback, useEffect, useMemo, useRef, type RefObject } from "react";
import { api, type NodeLayout } from "@/api/client";
import { discardFailedEntityWrite, flushAllEntityWriters } from "@/api/useEntityWriter";
import { SerialQueue } from "@/lib/asyncQueue";
import { isMissingNode } from "@/lib/errorMessages";
import { errorMessage } from "./canvasAssetActions";
import { createCanvasLayoutSaver } from "./canvasLayoutSaver";
import {
  canvasStore,
  createTextSaver,
  type ActiveLayoutOverlay,
  type CanvasProjectSyncHandle,
  type CanvasTextSaver,
  type DragSession,
} from "./canvasStore";
import type { CanvasNodeProjectionMap } from "@/components/shared/workspaceContracts";
import type { TextEditorHandle } from "./TextEditor";

export function createExternalTextBodySync(options: {
  queue: SerialQueue;
  getTextSaver: () => CanvasTextSaver | null;
  editingID: RefObject<string | null>;
  editorRequest: RefObject<number>;
  textEditorRef: RefObject<TextEditorHandle | null>;
}): (nodeID: string) => void {
  let syncSeq = 0;
  return (nodeID) => {
    if (options.editingID.current !== nodeID) return;
    const request = options.editorRequest.current;
    const token = ++syncSeq;
    void options.queue
      .enqueue(async () => {
        if (
          request !== options.editorRequest.current ||
          token !== syncSeq ||
          options.editingID.current !== nodeID
        ) {
          return;
        }
        const nodeRecord = await api.nodes.getNode(nodeID).catch((cause: unknown) => {
          if (isMissingNode(cause)) return null;
          throw cause;
        });
        if (
          !nodeRecord ||
          nodeRecord.type !== "text" ||
          request !== options.editorRequest.current ||
          token !== syncSeq ||
          options.editingID.current !== nodeID
        ) {
          return;
        }
        options
          .getTextSaver()
          ?.applyExternalTextBody(
            nodeID,
            nodeRecord.text_body,
            (body) => options.textEditorRef.current?.applyExternalBody(body) ?? false,
          );
      }, false)
      .catch(() => {});
  };
}

interface CanvasProjectRuntime {
  readonly queue: SerialQueue;
  readonly textSaver: ReturnType<typeof createTextSaver>;
  readonly layoutSaver: ReturnType<typeof createCanvasLayoutSaver>;
  readonly reloadCanvas: (changedNodeID?: string) => Promise<void>;
  readonly reloadCanvasWithResult: () => Promise<{
    accepted: boolean;
    projection: CanvasNodeProjectionMap;
  }>;
  readonly applySavedLayouts: (layouts: readonly NodeLayout[]) => void;
  readonly run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  readonly registerPromptEditorFlush: (flush: (() => void) | null) => void;
  readonly flushPendingCanvasLayouts: () => Promise<void>;
  readonly flushAllPending: () => Promise<void>;
  readonly textDocuments: {
    readonly body: (id: string) => string | undefined;
    readonly change: (id: string, body: string) => void;
    readonly flush: (id: string) => void;
    readonly revision: (id: string) => number;
    readonly reportLoadedBody: (id: string, body: string | undefined) => void;
  };
}

export interface UseCanvasProjectRuntimeOptions {
  readonly projectID: string;
  readonly isTaskLocked: (nodeID: string) => boolean;
  readonly setError: (value: string | ((current: string) => string)) => void;
  readonly setPositionError: (value: string) => void;
  readonly dismissNodeLengthHint: (nodeID: string) => void;
  readonly bumpTextRevision: (nodeID: string) => void;
  readonly textRevisions: Record<string, number>;
  readonly dragSessions: RefObject<Map<string, DragSession>>;
  readonly nextZIndex: RefObject<number>;
  readonly audioDrawerHeights: RefObject<Map<string, number>>;
  readonly editingID: RefObject<string | null>;
  readonly editorRequest: RefObject<number>;
  readonly textEditorRef: RefObject<TextEditorHandle | null>;
  readonly promptEditorFlushRef: RefObject<(() => void) | null>;
  readonly discardNodeFeedbackRef: RefObject<(nodeID: string) => void>;
  readonly cancelActiveResizeRef: RefObject<() => boolean>;
  readonly cancelResizeForNodeRef: RefObject<(nodeID: string) => void>;
  readonly getActiveResizeOverlayRef: RefObject<
    (nodeID: string) => ActiveLayoutOverlay | undefined
  >;
  readonly getActiveGroupZOverrideRef: RefObject<(groupID: string) => number | undefined>;
  readonly closeMatchingNodeUI: (shouldClose: (nodeID: string) => boolean) => void;
  readonly pruneNodeUI: (liveNodeIDs: ReadonlySet<string>) => void;
}

export function useCanvasProjectRuntime({
  projectID,
  isTaskLocked,
  setError,
  setPositionError,
  dismissNodeLengthHint,
  bumpTextRevision,
  textRevisions,
  dragSessions,
  nextZIndex,
  audioDrawerHeights,
  editingID,
  editorRequest,
  textEditorRef,
  promptEditorFlushRef,
  discardNodeFeedbackRef,
  cancelActiveResizeRef,
  cancelResizeForNodeRef,
  getActiveResizeOverlayRef,
  getActiveGroupZOverrideRef,
  closeMatchingNodeUI,
  pruneNodeUI,
}: UseCanvasProjectRuntimeOptions): CanvasProjectRuntime {
  const syncHandleRef = useRef<CanvasProjectSyncHandle | null>(null);
  const textSaverRef = useRef<CanvasTextSaver | null>(null);

  const queue = useMemo(
    () => new SerialQueue((cause) => setError(errorMessage(cause))),
    [projectID, setError],
  );

  const onExternalBodyInvalidated = useMemo(
    () =>
      createExternalTextBodySync({
        queue,
        getTextSaver: () => textSaverRef.current,
        editingID,
        editorRequest,
        textEditorRef,
      }),
    [editorRequest, editingID, queue, textEditorRef],
  );

  const textSaver = useMemo(
    () =>
      createTextSaver({
        queue,
        isTaskLocked,
        onError: setError,
        clearErrorIfCurrent: (message) =>
          setError((current) => (current === message ? "" : current)),
        onRevisionChange: (nodeID) => {
          dismissNodeLengthHint(nodeID);
          bumpTextRevision(nodeID);
        },
        onExternalBodyInvalidated,
      }),
    [
      bumpTextRevision,
      dismissNodeLengthHint,
      isTaskLocked,
      onExternalBodyInvalidated,
      queue,
      setError,
    ],
  );
  textSaverRef.current = textSaver;

  const layoutSaver = useMemo(
    () =>
      createCanvasLayoutSaver({
        projectID,
        queue,
        dragSessions,
        getActiveGestureOverlay: (nodeID) => getActiveResizeOverlayRef.current(nodeID),
        getActiveGroupZOverride: (groupID) => getActiveGroupZOverrideRef.current(groupID),
        onApplySavedLayouts: (layouts) => {
          syncHandleRef.current?.applySavedLayouts(layouts);
        },
        onReloadCanvas: async () => (await syncHandleRef.current?.reload()) ?? false,
        onAdoptNodesToGroup: async (groupID, positions) => {
          await api.projects.addNodesToGroup(projectID, groupID, positions);
        },
        onError: setPositionError,
      }),
    [
      dragSessions,
      getActiveGroupZOverrideRef,
      getActiveResizeOverlayRef,
      projectID,
      queue,
      setPositionError,
    ],
  );

  useEffect(() => () => textSaver.clearTimers(), [textSaver]);

  useEffect(() => {
    const sync = canvasStore.getState().startProjectSync({
      projectID,
      queue,
      getNextZIndex: () => nextZIndex.current,
      setNextZIndex: (next) => {
        nextZIndex.current = next;
      },
      invalidateCleanTextBody: (nodeID) => textSaver.invalidateCleanTextBody(nodeID),
      discardTextState: (nodeID) => textSaver.discardTextState(nodeID),
      discardNode: (nodeID) => layoutSaver.discardNode(nodeID),
      onNodeDeleted: (nodeID) => {
        cancelResizeForNodeRef.current(nodeID);
        audioDrawerHeights.current.delete(nodeID);
        discardFailedEntityWrite(nodeID);
        discardNodeFeedbackRef.current(nodeID);
        if (editingID.current === nodeID) editorRequest.current += 1;
        closeMatchingNodeUI((candidate) => candidate === nodeID);
      },
      pruneNodeUI,
    });
    syncHandleRef.current = sync;
    sync.enqueueInitialLoad();
    return () => {
      sync.dispose();
      if (syncHandleRef.current === sync) syncHandleRef.current = null;
    };
  }, [
    audioDrawerHeights,
    cancelResizeForNodeRef,
    closeMatchingNodeUI,
    discardNodeFeedbackRef,
    editingID,
    editorRequest,
    layoutSaver,
    nextZIndex,
    projectID,
    pruneNodeUI,
    queue,
    textSaver,
  ]);

  useEffect(() => () => canvasStore.getState().reset(), [projectID]);

  const reloadCanvas = useCallback(async (changedNodeID?: string): Promise<void> => {
    await syncHandleRef.current?.reload(changedNodeID);
  }, []);

  const reloadCanvasWithResult = useCallback(
    () =>
      queue.enqueue(async () => {
        const accepted = (await syncHandleRef.current?.reload()) ?? false;
        return { accepted, projection: canvasStore.getState().nodeProjection };
      }, false),
    [queue],
  );

  const applySavedLayouts = useCallback((layouts: readonly NodeLayout[]) => {
    syncHandleRef.current?.applySavedLayouts(layouts);
  }, []);

  const run = useCallback(
    <Value>(work: () => Promise<Value>, reportError = true): Promise<Value> =>
      queue.enqueue(work, reportError),
    [queue],
  );

  const registerPromptEditorFlush = useCallback(
    (flush: (() => void) | null) => {
      promptEditorFlushRef.current = flush;
    },
    [promptEditorFlushRef],
  );

  const flushPendingCanvasLayouts = useCallback(async () => {
    cancelActiveResizeRef.current();
    await layoutSaver.flushPendingLayouts();
  }, [cancelActiveResizeRef, layoutSaver]);

  const flushAllPending = useCallback(async () => {
    cancelActiveResizeRef.current();
    promptEditorFlushRef.current?.();
    textEditorRef.current?.flushPendingComposition();
    await Promise.all([
      textSaver.flushAllText(),
      layoutSaver.flushPendingLayouts(),
      flushAllEntityWriters(),
    ]);
    await queue.waitTail();
  }, [cancelActiveResizeRef, layoutSaver, promptEditorFlushRef, queue, textEditorRef, textSaver]);

  useEffect(() => canvasStore.getState().registerPreUndoFlush(flushAllPending), [flushAllPending]);

  const textDocuments = useMemo(
    () => ({
      body: (id: string) => textSaver.getTextBody(id),
      change: (id: string, body: string) => textSaver.stageText(id, body),
      flush: (id: string) => textSaver.flushText(id),
      revision: (id: string) => textRevisions[id] ?? 0,
      reportLoadedBody: (id: string, body: string | undefined) =>
        textSaver.setLoadedTextBody(id, body),
    }),
    [textRevisions, textSaver],
  );

  return {
    queue,
    textSaver,
    layoutSaver,
    reloadCanvas,
    reloadCanvasWithResult,
    applySavedLayouts,
    run,
    registerPromptEditorFlush,
    flushPendingCanvasLayouts,
    flushAllPending,
    textDocuments,
  };
}
