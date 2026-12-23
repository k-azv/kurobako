import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  api,
  type BatchExportItemRequest,
  type BatchExportResult,
  type BatchExportSource,
} from "@/api/client";
import { subscribeBatchExportProgress } from "@/api/events";
import {
  applyBatchExportProgress,
  buildBatchExportItemRequests,
  computeBatchExportDedupPlan,
  createBatchExportProgressTracker,
  createEmptySourceState,
  deriveInitialBatchExportSelection,
  deriveInitialCanvasSelection,
  extractFailedRetryItems,
  filterBatchExportItems,
  mergeSameDirBatchExportResult,
  orderBatchExportCanvasNodes,
  reconcileBatchExportSourceState,
  toggleBatchExportSelection,
  toggleVisibleBatchExportSelection,
  toBatchExportAssetItem,
  toBatchExportCanvasItem,
  type BatchExportDedupPlan,
  type BatchExportItem,
  type BatchExportKindFilter,
  type BatchExportProgressTracker,
  type BatchExportSourceState,
} from "./batchExportState";
import type { CanvasTextSaver } from "./canvasStore";
import type { TextEditorHandle } from "./TextEditor";

type BatchExportPhase = "select" | "running" | "result";
type BatchExportLoadPhase = "loading" | "ready" | "error";

interface BatchExportAttempt {
  readonly source: BatchExportSource;
  readonly targetDir: string;
  readonly submittedItems: BatchExportItemRequest[];
  readonly plannedTotal: number;
  readonly baseResult: BatchExportResult | null;
}

interface UseBatchExportOptions {
  open: boolean;
  projectID: string;
  initialSelectedNodeIDs?: readonly string[];
  textEditorRef: RefObject<TextEditorHandle | null>;
  textSaver: CanvasTextSaver;
  onClose: () => void;
}

function createBatchExportJobID(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `batch-export-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function createEmptySourceStates(): Record<BatchExportSource, BatchExportSourceState> {
  return {
    canvas_nodes: createEmptySourceState(),
    project_assets: createEmptySourceState(),
  };
}

function createEmptyItemsBySource(): Record<BatchExportSource, BatchExportItem[]> {
  return {
    canvas_nodes: [],
    project_assets: [],
  };
}

function initSourceStateFromItems(items: readonly BatchExportItem[]): BatchExportSourceState {
  const initial = deriveInitialBatchExportSelection(items);
  return {
    initialized: true,
    kindFilter: "all",
    onlyGenerated: initial.onlyGenerated,
    selectedIDs: initial.selectedIDs,
    emptySelectionHint: false,
  };
}

export interface BatchExportController {
  phase: BatchExportPhase;
  loadPhase: BatchExportLoadPhase;
  loadErrorKind: "flush" | "load";
  loadErrorCause: unknown;
  activeSource: BatchExportSource;
  setActiveSource: (source: BatchExportSource) => void;
  items: BatchExportItem[];
  visibleItems: BatchExportItem[];
  kindFilter: BatchExportKindFilter;
  setKindFilter: (filter: BatchExportKindFilter) => void;
  onlyGenerated: boolean;
  setOnlyGenerated: (value: boolean | ((current: boolean) => boolean)) => void;
  selectedIDs: Set<string>;
  allVisibleSelected: boolean;
  showEmptySelectionHint: boolean;
  dedupPlan: BatchExportDedupPlan;
  choosingDirectory: boolean;
  cancelling: boolean;
  actionErrorKind: "flush" | "choose" | null;
  actionErrorCause: unknown;
  progressTracker: BatchExportProgressTracker | null;
  targetDir: string;
  result: BatchExportResult | null;
  fatalErrorCause: unknown;
  canRetryFailed: boolean;
  canRetryNewDirectory: boolean;
  openingFolder: boolean;
  openFolderErrorCause: unknown;
  isRunning: boolean;
  reload: () => Promise<void>;
  toggleItem: (itemID: string) => void;
  toggleVisible: () => void;
  clearSelection: () => void;
  resetFilters: () => void;
  startExport: () => Promise<void>;
  cancelExport: () => Promise<void>;
  retryFailedItems: () => Promise<void>;
  retryWithNewDirectory: () => Promise<void>;
  openExportFolder: () => Promise<void>;
  backToList: () => void;
  requestClose: () => void;
}

export function useBatchExport({
  open,
  projectID,
  initialSelectedNodeIDs,
  textEditorRef,
  textSaver,
  onClose,
}: UseBatchExportOptions): BatchExportController {
  const [phase, setPhase] = useState<BatchExportPhase>("select");
  const [loadPhase, setLoadPhase] = useState<BatchExportLoadPhase>("loading");
  const [loadErrorKind, setLoadErrorKind] = useState<"flush" | "load">("load");
  const [loadErrorCause, setLoadErrorCause] = useState<unknown>(null);

  const [activeSource, setActiveSourceState] = useState<BatchExportSource>("canvas_nodes");
  const [itemsBySource, setItemsBySource] =
    useState<Record<BatchExportSource, BatchExportItem[]>>(createEmptyItemsBySource);
  const [sourceStates, setSourceStates] =
    useState<Record<BatchExportSource, BatchExportSourceState>>(createEmptySourceStates);

  const [choosingDirectory, setChoosingDirectory] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [actionErrorKind, setActionErrorKind] = useState<"flush" | "choose" | null>(null);
  const [actionErrorCause, setActionErrorCause] = useState<unknown>(null);

  const [progressTracker, setProgressTracker] = useState<BatchExportProgressTracker | null>(null);
  const [targetDir, setTargetDir] = useState("");
  const [result, setResult] = useState<BatchExportResult | null>(null);
  const [fatalErrorCause, setFatalErrorCause] = useState<unknown>(null);

  const [openingFolder, setOpeningFolder] = useState(false);
  const [openFolderErrorCause, setOpenFolderErrorCause] = useState<unknown>(null);

  const sessionRef = useRef(0);
  const progressUnsubRef = useRef<(() => void) | null>(null);
  const activeSourceRef = useRef<BatchExportSource>("canvas_nodes");
  const itemsBySourceRef = useRef<Record<BatchExportSource, BatchExportItem[]>>(
    createEmptyItemsBySource(),
  );
  const initialSelectedRef = useRef<readonly string[] | undefined>(initialSelectedNodeIDs);
  const lastLoadPreserveRef = useRef(false);
  const attemptSourceRef = useRef<BatchExportSource>("canvas_nodes");
  const submittedItemsRef = useRef<BatchExportItemRequest[]>([]);
  const submittedPlannedTotalRef = useRef(0);
  const activeJobIDRef = useRef<string | null>(null);
  const cancelRequestedJobIDRef = useRef<string | null>(null);
  const pendingCancelJobIDRef = useRef<string | null>(null);

  activeSourceRef.current = activeSource;
  itemsBySourceRef.current = itemsBySource;

  const releaseProgressSubscription = useCallback(() => {
    const unsubscribe = progressUnsubRef.current;
    progressUnsubRef.current = null;
    unsubscribe?.();
  }, []);

  const resetJobCancellationRefs = useCallback(() => {
    activeJobIDRef.current = null;
    cancelRequestedJobIDRef.current = null;
    pendingCancelJobIDRef.current = null;
    setCancelling(false);
  }, []);

  const flushTextDrafts = useCallback(
    async (nodeIDs?: readonly string[]) => {
      textEditorRef.current?.flushPendingComposition();
      if (!nodeIDs) {
        await textSaver.flushAllText();
        return;
      }
      if (nodeIDs.length === 0) return;
      await Promise.all(nodeIDs.map((nodeID) => textSaver.flushTextAndWait(nodeID)));
    },
    [textEditorRef, textSaver],
  );

  const loadCandidates = useCallback(
    async (options: { preserveState: boolean }) => {
      const session = sessionRef.current;
      lastLoadPreserveRef.current = options.preserveState;
      setLoadPhase("loading");
      setLoadErrorCause(null);
      setActionErrorKind(null);
      setActionErrorCause(null);
      setOpenFolderErrorCause(null);

      try {
        await flushTextDrafts();
      } catch (cause) {
        if (session !== sessionRef.current) return;
        setLoadErrorKind("flush");
        setLoadErrorCause(cause);
        setLoadPhase("error");
        return;
      }
      if (session !== sessionRef.current) return;

      try {
        const snapshot = await api.projects.getBatchExportCandidates(projectID);
        if (session !== sessionRef.current) return;
        const nextCanvasItems = orderBatchExportCanvasNodes(snapshot.canvas_nodes).map(
          toBatchExportCanvasItem,
        );
        const nextAssetItems = snapshot.project_assets.map(toBatchExportAssetItem);
        const nextItemsBySource = {
          canvas_nodes: nextCanvasItems,
          project_assets: nextAssetItems,
        };
        itemsBySourceRef.current = nextItemsBySource;
        setItemsBySource(nextItemsBySource);

        if (options.preserveState) {
          setSourceStates((current) => ({
            canvas_nodes: reconcileBatchExportSourceState(current.canvas_nodes, nextCanvasItems),
            project_assets: reconcileBatchExportSourceState(current.project_assets, nextAssetItems),
          }));
        } else {
          const initialCanvas = deriveInitialCanvasSelection(
            nextCanvasItems,
            initialSelectedRef.current,
          );
          const initialAssets =
            activeSourceRef.current === "project_assets"
              ? initSourceStateFromItems(nextAssetItems)
              : createEmptySourceState();
          setSourceStates({
            canvas_nodes: {
              initialized: true,
              kindFilter: "all",
              onlyGenerated: initialCanvas.onlyGenerated,
              selectedIDs: initialCanvas.selectedIDs,
              emptySelectionHint: initialCanvas.emptySelectionHint,
            },
            project_assets: initialAssets,
          });
        }
        setLoadPhase("ready");
      } catch (cause) {
        if (session !== sessionRef.current) return;
        setLoadErrorKind("load");
        setLoadErrorCause(cause);
        setLoadPhase("error");
      }
    },
    [flushTextDrafts, projectID],
  );

  useEffect(() => {
    sessionRef.current += 1;
    releaseProgressSubscription();
    resetJobCancellationRefs();
    if (!open) {
      setChoosingDirectory(false);
      setOpeningFolder(false);
      return;
    }
    initialSelectedRef.current = initialSelectedNodeIDs;
    activeSourceRef.current = "canvas_nodes";
    itemsBySourceRef.current = createEmptyItemsBySource();
    attemptSourceRef.current = "canvas_nodes";
    submittedItemsRef.current = [];
    submittedPlannedTotalRef.current = 0;
    setPhase("select");
    setActiveSourceState("canvas_nodes");
    setItemsBySource(createEmptyItemsBySource());
    setSourceStates(createEmptySourceStates());
    setChoosingDirectory(false);
    setActionErrorKind(null);
    setActionErrorCause(null);
    setProgressTracker(null);
    setTargetDir("");
    setResult(null);
    setFatalErrorCause(null);
    setOpeningFolder(false);
    setOpenFolderErrorCause(null);
    void loadCandidates({ preserveState: false });
    return () => {
      sessionRef.current += 1;
      releaseProgressSubscription();
      activeJobIDRef.current = null;
      cancelRequestedJobIDRef.current = null;
      pendingCancelJobIDRef.current = null;
    };
  }, [loadCandidates, open, releaseProgressSubscription, resetJobCancellationRefs]);

  const activeItems = itemsBySource[activeSource];
  const activeState = sourceStates[activeSource];

  const updateActiveSourceState = useCallback(
    (updater: (current: BatchExportSourceState) => BatchExportSourceState) => {
      const source = activeSourceRef.current;
      setSourceStates((current) => ({
        ...current,
        [source]: updater(current[source]),
      }));
    },
    [],
  );

  const setActiveSource = useCallback(
    (nextSource: BatchExportSource) => {
      activeSourceRef.current = nextSource;
      setActiveSourceState(nextSource);
      if (loadPhase !== "ready") return;
      setSourceStates((current) => {
        if (current[nextSource].initialized) return current;
        return {
          ...current,
          [nextSource]: initSourceStateFromItems(itemsBySourceRef.current[nextSource]),
        };
      });
    },
    [loadPhase],
  );

  const setKindFilter = useCallback(
    (kindFilter: BatchExportKindFilter) => {
      updateActiveSourceState((current) => ({ ...current, kindFilter }));
    },
    [updateActiveSourceState],
  );

  const setOnlyGenerated = useCallback(
    (value: boolean | ((current: boolean) => boolean)) => {
      updateActiveSourceState((current) => ({
        ...current,
        onlyGenerated: typeof value === "function" ? value(current.onlyGenerated) : value,
      }));
    },
    [updateActiveSourceState],
  );

  const visibleItems = useMemo(
    () => filterBatchExportItems(activeItems, activeState.kindFilter, activeState.onlyGenerated),
    [activeItems, activeState.kindFilter, activeState.onlyGenerated],
  );

  const dedupPlan = useMemo(
    () => computeBatchExportDedupPlan(activeItems, activeState.selectedIDs),
    [activeItems, activeState.selectedIDs],
  );

  const allVisibleSelected =
    visibleItems.length > 0 && visibleItems.every((item) => activeState.selectedIDs.has(item.id));
  const showEmptySelectionHint =
    activeSource === "canvas_nodes" &&
    activeState.emptySelectionHint &&
    activeState.selectedIDs.size === 0 &&
    activeItems.length > 0;
  const isRunning = phase === "running" || choosingDirectory;

  const toggleItem = useCallback(
    (itemID: string) => {
      updateActiveSourceState((current) => {
        const selectedIDs = toggleBatchExportSelection(current.selectedIDs, itemID);
        return {
          ...current,
          selectedIDs,
          emptySelectionHint: current.emptySelectionHint && selectedIDs.size === 0,
        };
      });
    },
    [updateActiveSourceState],
  );

  const toggleVisible = useCallback(() => {
    updateActiveSourceState((current) => {
      const selectedIDs = toggleVisibleBatchExportSelection(current.selectedIDs, visibleItems);
      return {
        ...current,
        selectedIDs,
        emptySelectionHint: current.emptySelectionHint && selectedIDs.size === 0,
      };
    });
  }, [updateActiveSourceState, visibleItems]);

  const clearSelection = useCallback(() => {
    updateActiveSourceState((current) => ({
      ...current,
      selectedIDs: new Set<string>(),
    }));
  }, [updateActiveSourceState]);

  const resetFilters = useCallback(() => {
    updateActiveSourceState((current) => ({
      ...current,
      kindFilter: "all",
      onlyGenerated: false,
    }));
  }, [updateActiveSourceState]);

  const requestClose = useCallback(() => {
    if (isRunning) return;
    onClose();
  }, [isRunning, onClose]);

  const reload = useCallback(
    () => loadCandidates({ preserveState: lastLoadPreserveRef.current }),
    [loadCandidates],
  );

  const backToList = useCallback(() => {
    if (isRunning) return;
    setPhase("select");
    setResult(null);
    setFatalErrorCause(null);
    setProgressTracker(null);
    setActionErrorKind(null);
    setActionErrorCause(null);
    setOpenFolderErrorCause(null);
    void loadCandidates({ preserveState: true });
  }, [isRunning, loadCandidates]);

  const chooseTargetDirectory = useCallback(async (session: number): Promise<string> => {
    setChoosingDirectory(true);
    try {
      return await api.mediaFiles.chooseExportDirectory();
    } catch (cause) {
      if (session === sessionRef.current) {
        setActionErrorKind("choose");
        setActionErrorCause(cause);
      }
      return "";
    } finally {
      if (session === sessionRef.current) setChoosingDirectory(false);
    }
  }, []);

  const runExportJob = useCallback(
    async (session: number, attempt: BatchExportAttempt) => {
      const jobID = createBatchExportJobID();
      attemptSourceRef.current = attempt.source;
      if (!attempt.baseResult) {
        submittedItemsRef.current = attempt.submittedItems;
        submittedPlannedTotalRef.current = attempt.plannedTotal;
      }
      activeJobIDRef.current = jobID;
      cancelRequestedJobIDRef.current = null;
      pendingCancelJobIDRef.current = null;
      setCancelling(false);
      setTargetDir(attempt.targetDir);
      setFatalErrorCause(null);
      setActionErrorKind(null);
      setActionErrorCause(null);
      setOpenFolderErrorCause(null);

      releaseProgressSubscription();
      setProgressTracker(createBatchExportProgressTracker(jobID, attempt.plannedTotal));
      const unsubscribe = subscribeBatchExportProgress((incoming) => {
        if (session !== sessionRef.current || incoming.job_id !== activeJobIDRef.current) return;
        setProgressTracker((current) =>
          current ? applyBatchExportProgress(current, incoming) : current,
        );
        if (pendingCancelJobIDRef.current === incoming.job_id) {
          pendingCancelJobIDRef.current = null;
          void api.projects.cancelBatchExport(incoming.job_id).catch(() => {});
        }
      });
      progressUnsubRef.current = unsubscribe;
      setPhase("running");

      try {
        const exportResult = await api.projects.exportProjectBatch({
          project_id: projectID,
          job_id: jobID,
          source: attempt.source,
          target_dir: attempt.targetDir,
          items: attempt.submittedItems,
        });
        if (session !== sessionRef.current) return;
        const nextResult = attempt.baseResult
          ? mergeSameDirBatchExportResult(attempt.baseResult, exportResult)
          : exportResult;
        setResult(nextResult);
        setTargetDir(nextResult.target_dir || attempt.targetDir);
        setPhase("result");
      } catch (cause) {
        if (session !== sessionRef.current) return;
        // 同目录重试若退化为目录级错误，将待重提集合收敛为本次未成功子集，避免换目录误重导前次已成功项
        submittedItemsRef.current = attempt.submittedItems;
        submittedPlannedTotalRef.current = attempt.plannedTotal;
        setResult(null);
        setFatalErrorCause(cause);
        setPhase("result");
      } finally {
        if (progressUnsubRef.current === unsubscribe) {
          progressUnsubRef.current = null;
        }
        unsubscribe();
        if (session === sessionRef.current && activeJobIDRef.current === jobID) {
          resetJobCancellationRefs();
        }
      }
    },
    [projectID, releaseProgressSubscription, resetJobCancellationRefs],
  );

  const startExport = useCallback(async () => {
    if (phase !== "select" || loadPhase !== "ready" || choosingDirectory) return;
    if (dedupPlan.plannedFileCount === 0) return;

    const session = sessionRef.current;
    const source = activeSourceRef.current;
    setActionErrorKind(null);
    setActionErrorCause(null);
    setOpenFolderErrorCause(null);
    setFatalErrorCause(null);

    if (source === "canvas_nodes") {
      const selectedTextNodeIDs = dedupPlan.orderedSelectedItems
        .filter((item) => item.kind === "text")
        .map((item) => item.id);
      if (selectedTextNodeIDs.length > 0) {
        try {
          await flushTextDrafts(selectedTextNodeIDs);
        } catch (cause) {
          if (session !== sessionRef.current) return;
          setActionErrorKind("flush");
          setActionErrorCause(cause);
          return;
        }
        if (session !== sessionRef.current) return;
      }
    }

    const chosenDir = await chooseTargetDirectory(session);
    if (session !== sessionRef.current || !chosenDir) return;

    const requestItems = buildBatchExportItemRequests(dedupPlan.orderedSelectedItems);
    await runExportJob(session, {
      source,
      targetDir: chosenDir,
      submittedItems: requestItems,
      plannedTotal: dedupPlan.plannedFileCount,
      baseResult: null,
    });
  }, [
    chooseTargetDirectory,
    choosingDirectory,
    dedupPlan,
    flushTextDrafts,
    loadPhase,
    phase,
    runExportJob,
  ]);

  const cancelExport = useCallback(async () => {
    if (phase !== "running") return;
    const jobID = activeJobIDRef.current;
    if (!jobID || cancelRequestedJobIDRef.current === jobID) return;
    const session = sessionRef.current;
    cancelRequestedJobIDRef.current = jobID;
    setCancelling(true);
    try {
      const matched = await api.projects.cancelBatchExport(jobID);
      if (!matched && session === sessionRef.current && activeJobIDRef.current === jobID) {
        pendingCancelJobIDRef.current = jobID;
      }
    } catch {
      if (session === sessionRef.current && activeJobIDRef.current === jobID) {
        pendingCancelJobIDRef.current = jobID;
      }
    }
  }, [phase]);

  const retryItems = useMemo(() => {
    if (!result) return [];
    return extractFailedRetryItems(submittedItemsRef.current, result);
  }, [result]);

  const canRetryFailed = Boolean(
    result && (result.target_dir || targetDir) && retryItems.length > 0,
  );
  const canRetryNewDirectory = Boolean(
    (fatalErrorCause && submittedItemsRef.current.length > 0) || retryItems.length > 0,
  );

  const retryFailedItems = useCallback(async () => {
    if (phase !== "result" || choosingDirectory || !result) return;
    const nextRetryItems = extractFailedRetryItems(submittedItemsRef.current, result);
    const retryDir = result.target_dir || targetDir;
    if (nextRetryItems.length === 0 || !retryDir) return;
    await runExportJob(sessionRef.current, {
      source: attemptSourceRef.current,
      targetDir: retryDir,
      submittedItems: nextRetryItems,
      plannedTotal: nextRetryItems.length,
      baseResult: result,
    });
  }, [choosingDirectory, phase, result, runExportJob, targetDir]);

  const retryWithNewDirectory = useCallback(async () => {
    if (phase !== "result" || choosingDirectory) return;
    const isFullRetry = Boolean(fatalErrorCause || !result);
    const nextItems = isFullRetry
      ? submittedItemsRef.current
      : extractFailedRetryItems(submittedItemsRef.current, result!);
    if (nextItems.length === 0) return;

    const session = sessionRef.current;
    setActionErrorKind(null);
    setActionErrorCause(null);
    const chosenDir = await chooseTargetDirectory(session);
    if (session !== sessionRef.current || !chosenDir) return;

    await runExportJob(session, {
      source: attemptSourceRef.current,
      targetDir: chosenDir,
      submittedItems: nextItems,
      plannedTotal: isFullRetry ? submittedPlannedTotalRef.current : nextItems.length,
      baseResult: null,
    });
  }, [chooseTargetDirectory, choosingDirectory, fatalErrorCause, phase, result, runExportJob]);

  const openExportFolder = useCallback(async () => {
    if (!result?.target_dir || result.exported_count < 1 || openingFolder) return;
    const session = sessionRef.current;
    setOpeningFolder(true);
    setOpenFolderErrorCause(null);
    try {
      await api.mediaFiles.openExportDirectory(result.target_dir);
    } catch (cause) {
      if (session === sessionRef.current) setOpenFolderErrorCause(cause);
    } finally {
      if (session === sessionRef.current) setOpeningFolder(false);
    }
  }, [openingFolder, result]);

  return {
    phase,
    loadPhase,
    loadErrorKind,
    loadErrorCause,
    activeSource,
    setActiveSource,
    items: activeItems,
    visibleItems,
    kindFilter: activeState.kindFilter,
    setKindFilter,
    onlyGenerated: activeState.onlyGenerated,
    setOnlyGenerated,
    selectedIDs: activeState.selectedIDs,
    allVisibleSelected,
    showEmptySelectionHint,
    dedupPlan,
    choosingDirectory,
    cancelling,
    actionErrorKind,
    actionErrorCause,
    progressTracker,
    targetDir,
    result,
    fatalErrorCause,
    canRetryFailed,
    canRetryNewDirectory,
    openingFolder,
    openFolderErrorCause,
    isRunning,
    reload,
    toggleItem,
    toggleVisible,
    clearSelection,
    resetFilters,
    startExport,
    cancelExport,
    retryFailedItems,
    retryWithNewDirectory,
    openExportFolder,
    backToList,
    requestClose,
  };
}
