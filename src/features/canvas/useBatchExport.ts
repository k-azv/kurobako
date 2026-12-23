import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { api, type BatchExportItemRequest, type BatchExportResult } from "@/api/client";
import { subscribeBatchExportProgress } from "@/api/events";
import {
  applyBatchExportProgress,
  buildBatchExportItemRequests,
  computeBatchExportDedupPlan,
  createBatchExportProgressTracker,
  deriveInitialCanvasSelection,
  filterBatchExportItems,
  orderBatchExportCanvasNodes,
  toggleBatchExportSelection,
  toggleVisibleBatchExportSelection,
  toBatchExportCanvasItem,
  type BatchExportDedupPlan,
  type BatchExportItem,
  type BatchExportKindFilter,
  type BatchExportProgressTracker,
} from "./batchExportState";
import type { CanvasTextSaver } from "./canvasStore";
import type { TextEditorHandle } from "./TextEditor";

type BatchExportPhase = "select" | "running" | "result";
type BatchExportLoadPhase = "loading" | "ready" | "error";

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

export interface BatchExportController {
  phase: BatchExportPhase;
  loadPhase: BatchExportLoadPhase;
  loadErrorKind: "flush" | "load";
  loadErrorCause: unknown;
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
  actionErrorKind: "flush" | "choose" | null;
  actionErrorCause: unknown;
  progressTracker: BatchExportProgressTracker | null;
  targetDir: string;
  result: BatchExportResult | null;
  fatalErrorCause: unknown;
  openingFolder: boolean;
  openFolderErrorCause: unknown;
  isRunning: boolean;
  reload: () => Promise<void>;
  toggleItem: (itemID: string) => void;
  toggleVisible: () => void;
  clearSelection: () => void;
  resetFilters: () => void;
  startExport: () => Promise<void>;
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

  const [items, setItems] = useState<BatchExportItem[]>([]);
  const [kindFilter, setKindFilter] = useState<BatchExportKindFilter>("all");
  const [onlyGenerated, setOnlyGenerated] = useState(false);
  const [selectedIDs, setSelectedIDs] = useState<Set<string>>(() => new Set());
  const [emptySelectionHint, setEmptySelectionHint] = useState(false);

  const [choosingDirectory, setChoosingDirectory] = useState(false);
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
  const submittedItemsRef = useRef<BatchExportItemRequest[]>([]);
  const initialSelectedRef = useRef<readonly string[] | undefined>(initialSelectedNodeIDs);
  if (open && phase === "select" && items.length === 0) {
    initialSelectedRef.current = initialSelectedNodeIDs;
  }

  const releaseProgressSubscription = useCallback(() => {
    const unsubscribe = progressUnsubRef.current;
    progressUnsubRef.current = null;
    unsubscribe?.();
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

  const loadCandidates = useCallback(async () => {
    const session = sessionRef.current;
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
      const ordered = orderBatchExportCanvasNodes(snapshot.canvas_nodes).map(
        toBatchExportCanvasItem,
      );
      const initial = deriveInitialCanvasSelection(ordered, initialSelectedRef.current);
      setItems(ordered);
      setKindFilter("all");
      setOnlyGenerated(initial.onlyGenerated);
      setSelectedIDs(initial.selectedIDs);
      setEmptySelectionHint(initial.emptySelectionHint);
      setLoadPhase("ready");
    } catch (cause) {
      if (session !== sessionRef.current) return;
      setLoadErrorKind("load");
      setLoadErrorCause(cause);
      setLoadPhase("error");
    }
  }, [flushTextDrafts, projectID]);

  useEffect(() => {
    sessionRef.current += 1;
    releaseProgressSubscription();
    if (!open) {
      setChoosingDirectory(false);
      setOpeningFolder(false);
      return;
    }
    setPhase("select");
    setItems([]);
    setKindFilter("all");
    setOnlyGenerated(false);
    setSelectedIDs(new Set());
    setEmptySelectionHint(false);
    initialSelectedRef.current = initialSelectedNodeIDs;
    setChoosingDirectory(false);
    setActionErrorKind(null);
    setActionErrorCause(null);
    setProgressTracker(null);
    setTargetDir("");
    setResult(null);
    setFatalErrorCause(null);
    setOpeningFolder(false);
    setOpenFolderErrorCause(null);
    submittedItemsRef.current = [];
    void loadCandidates();
    return () => {
      sessionRef.current += 1;
      releaseProgressSubscription();
    };
  }, [loadCandidates, open, releaseProgressSubscription]);

  const visibleItems = useMemo(
    () => filterBatchExportItems(items, kindFilter, onlyGenerated),
    [items, kindFilter, onlyGenerated],
  );

  const dedupPlan = useMemo(
    () => computeBatchExportDedupPlan(items, selectedIDs),
    [items, selectedIDs],
  );

  const allVisibleSelected =
    visibleItems.length > 0 && visibleItems.every((item) => selectedIDs.has(item.id));
  const showEmptySelectionHint =
    emptySelectionHint && selectedIDs.size === 0 && items.length > 0;
  const isRunning = phase === "running" || choosingDirectory;

  const toggleItem = useCallback((itemID: string) => {
    setSelectedIDs((current) => toggleBatchExportSelection(current, itemID));
  }, []);

  const toggleVisible = useCallback(() => {
    setSelectedIDs((current) => toggleVisibleBatchExportSelection(current, visibleItems));
  }, [visibleItems]);

  const clearSelection = useCallback(() => {
    setSelectedIDs(new Set());
  }, []);

  const resetFilters = useCallback(() => {
    setKindFilter("all");
    setOnlyGenerated(false);
  }, []);

  const requestClose = useCallback(() => {
    if (isRunning) return;
    onClose();
  }, [isRunning, onClose]);

  const backToList = useCallback(() => {
    if (isRunning) return;
    setPhase("select");
    setResult(null);
    setFatalErrorCause(null);
    setProgressTracker(null);
    setOpenFolderErrorCause(null);
    void loadCandidates();
  }, [isRunning, loadCandidates]);

  const startExport = useCallback(async () => {
    if (phase !== "select" || loadPhase !== "ready" || choosingDirectory) return;
    if (dedupPlan.plannedFileCount === 0) return;

    const session = sessionRef.current;
    setActionErrorKind(null);
    setActionErrorCause(null);
    setOpenFolderErrorCause(null);
    setFatalErrorCause(null);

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

    setChoosingDirectory(true);
    let chosenDir = "";
    try {
      chosenDir = await api.mediaFiles.chooseExportDirectory();
    } catch (cause) {
      if (session === sessionRef.current) {
        setActionErrorKind("choose");
        setActionErrorCause(cause);
      }
      return;
    } finally {
      if (session === sessionRef.current) setChoosingDirectory(false);
    }

    if (session !== sessionRef.current || !chosenDir) return;

    const jobID = createBatchExportJobID();
    const requestItems = buildBatchExportItemRequests(dedupPlan.orderedSelectedItems);
    submittedItemsRef.current = requestItems;
    setTargetDir(chosenDir);

    releaseProgressSubscription();
    setProgressTracker(createBatchExportProgressTracker(jobID));
    const unsubscribe = subscribeBatchExportProgress((incoming) => {
      if (session !== sessionRef.current) return;
      setProgressTracker((current) =>
        current ? applyBatchExportProgress(current, incoming) : current,
      );
    });
    progressUnsubRef.current = unsubscribe;
    setPhase("running");

    try {
      const exportResult = await api.projects.exportProjectBatch({
        project_id: projectID,
        job_id: jobID,
        source: "canvas_nodes",
        target_dir: chosenDir,
        items: requestItems,
      });
      if (session !== sessionRef.current) return;
      setResult(exportResult);
      setPhase("result");
    } catch (cause) {
      if (session !== sessionRef.current) return;
      setResult(null);
      setFatalErrorCause(cause);
      setPhase("result");
    } finally {
      if (progressUnsubRef.current === unsubscribe) {
        progressUnsubRef.current = null;
      }
      unsubscribe();
    }
  }, [
    choosingDirectory,
    dedupPlan,
    flushTextDrafts,
    loadPhase,
    phase,
    projectID,
    releaseProgressSubscription,
  ]);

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
    items,
    visibleItems,
    kindFilter,
    setKindFilter,
    onlyGenerated,
    setOnlyGenerated,
    selectedIDs,
    allVisibleSelected,
    showEmptySelectionHint,
    dedupPlan,
    choosingDirectory,
    actionErrorKind,
    actionErrorCause,
    progressTracker,
    targetDir,
    result,
    fatalErrorCause,
    openingFolder,
    openFolderErrorCause,
    isRunning,
    reload: loadCandidates,
    toggleItem,
    toggleVisible,
    clearSelection,
    resetFilters,
    startExport,
    openExportFolder,
    backToList,
    requestClose,
  };
}
