import {
  createContext,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type Dispatch,
  type SetStateAction,
} from "react";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { NodeVersion } from "@/api/client";
import type { NodeKind } from "@/components/nodeKinds";
import type { NodeNameHighlightRange } from "@/components/shared/NodeNameControl";
import type {
  BranchVersionOptions,
  VersionBranchOutcome,
} from "@/components/shared/versionBranchFeedback";
import type {
  VersionApplyOutcome,
  VersionDeleteResult,
  VersionKind,
  VersionSwitchResult,
} from "@/components/shared/workspaceContracts";
import type { ConfigPreviewPlan } from "@/lib/configOverwrite";
import type { ProjectTaskView } from "@/lib/taskState";
import {
  EMPTY_FRESH_BATCH_MAP,
  clearFreshBatchEntry,
  createFreshBatchTrackerState,
  reconcileFreshBatchState,
  type ExpandedVersionStoreState,
} from "./freshBatchState";

export type { ExpandedVersionStoreState };
import {
  createIdleConnectionVisibilityState,
  type ConnectionVisibilityMode,
  type ConnectionVisibilityStoreState,
} from "./canvasConnectionVisibility";
import type { CanvasSearchMatch, CanvasSearchTarget } from "./canvasSearch";
import type { ResizeHandle } from "./nodeGeometry";
import type {
  CanvasPlaybackArbitrator,
  PlaybackFocusRegistry,
  VideoPositionRegistry,
} from "./usePlaybackLifecycle";

export const TextDocumentContext = createContext<{
  body: (nodeID: string) => string | undefined;
  change: (nodeID: string, body: string) => void;
  flush: (nodeID: string) => void;
  revision: (nodeID: string) => number;
  reportLoadedBody?: (nodeID: string, body: string | undefined) => void;
}>({
  body: () => undefined,
  change: () => {},
  flush: () => {},
  revision: () => 0,
});

export const EditingTextContext = createContext<string | null>(null);

export const MultiSelectionContext = createContext<ReadonlySet<string> | null>(null);

export type SelectedNodeStore = StoreApi<{ readonly selectedNodeID: string | null }>;

interface PlaybackSuspensionContextValue extends PlaybackFocusRegistry, VideoPositionRegistry {
  suspended: boolean;
  selectedNodeStore: SelectedNodeStore;
  arbitrator: CanvasPlaybackArbitrator;
}

const defaultPlaybackStore = createStore<{ readonly playingID: string | null }>(() => ({
  playingID: null,
}));

const defaultSelectedNodeStore: SelectedNodeStore = createStore(() => ({
  selectedNodeID: null,
}));

export const PlaybackSuspensionContext = createContext<PlaybackSuspensionContextValue>({
  suspended: false,
  selectedNodeStore: defaultSelectedNodeStore,
  arbitrator: {
    store: defaultPlaybackStore,
    startPlayback: () => {},
    reportPlayback: () => {},
    finishPlayback: () => {},
    getPlayingID: () => null,
    subscribe: () => () => {},
  },
  registerFocusListener: () => () => {},
  registerPauseHandler: () => () => {},
  registerVideoPosition: () => () => {},
  readVideoPosition: () => 0,
  pauseAndReadVideoPosition: () => 0,
});

export const NodeResizeContext = createContext<(nodeID: string) => void>(() => {});

export interface BeginNodeResizeInput {
  readonly nodeID: string;
  readonly kind: NodeKind;
  readonly handle: ResizeHandle;
  readonly pointerID: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly measuredHeight?: number;
}

export interface NodeResizeGestureContextValue {
  beginResize: (input: BeginNodeResizeInput) => boolean;
  updateResize: (pointerID: number, clientX: number, clientY: number) => void;
  commitResize: (pointerID: number) => void;
  cancelResize: (pointerID?: number) => void;
  cancelResizeForNode: (nodeID: string) => void;
  resetNodeSize: (nodeID: string) => void;
}

export const NodeResizeGestureContext = createContext<NodeResizeGestureContextValue>({
  beginResize: () => false,
  updateResize: () => {},
  commitResize: () => {},
  cancelResize: () => {},
  cancelResizeForNode: () => {},
  resetNodeSize: () => {},
});

export interface CanvasSearchStoreState {
  readonly open: boolean;
  readonly query: string;
  readonly normalizedQuery: string;
  readonly matches: readonly CanvasSearchMatch[];
  readonly rangesByNodeID: ReadonlyMap<string, readonly NodeNameHighlightRange[]>;
  readonly rangesByGroupID: ReadonlyMap<string, readonly NodeNameHighlightRange[]>;
  readonly activeTarget: CanvasSearchTarget | null;
  readonly locatedTarget: CanvasSearchTarget | null;
  readonly focusRequestSeq: number;
}

export function createIdleCanvasSearchState(): CanvasSearchStoreState {
  return {
    open: false,
    query: "",
    normalizedQuery: "",
    matches: [],
    rangesByNodeID: new Map(),
    rangesByGroupID: new Map(),
    activeTarget: null,
    locatedTarget: null,
    focusRequestSeq: 0,
  };
}

const defaultCanvasSearchStore = createStore<CanvasSearchStoreState>(() =>
  createIdleCanvasSearchState(),
);

export interface CanvasSearchContextValue {
  store: StoreApi<CanvasSearchStoreState>;
  openSearch: () => void;
  closeSearch: () => void;
  setQuery: (query: string, options?: { composing?: boolean }) => void;
  stepMatch: (direction: "next" | "prev") => void;
  setComposing: (composing: boolean) => void;
  isComposing: () => boolean;
}

export const CanvasSearchContext = createContext<CanvasSearchContextValue>({
  store: defaultCanvasSearchStore,
  openSearch: () => {},
  closeSearch: () => {},
  setQuery: () => {},
  stepMatch: () => {},
  setComposing: () => {},
  isComposing: () => false,
});

const defaultConnectionVisibilityStore = createStore<ConnectionVisibilityStoreState>(() =>
  createIdleConnectionVisibilityState(),
);

export interface CanvasConnectionVisibilityContextValue {
  store: StoreApi<ConnectionVisibilityStoreState>;
  setMode: (mode: ConnectionVisibilityMode) => void;
  setHoveredNodeID: (nodeID: string | null) => void;
  clearHoveredNodeID: (nodeID: string) => void;
  beginDrag: (nodeIDs: Iterable<string>) => number;
  endDrag: (token?: number) => void;
}

export const CanvasConnectionVisibilityContext =
  createContext<CanvasConnectionVisibilityContextValue>({
    store: defaultConnectionVisibilityStore,
    setMode: () => {},
    setHoveredNodeID: () => {},
    clearHoveredNodeID: () => {},
    beginDrag: () => 0,
    endDrag: () => {},
  });

export interface CanvasMinimapStoreState {
  readonly open: boolean;
  readonly dragging: boolean;
}

export function createIdleCanvasMinimapState(): CanvasMinimapStoreState {
  return { open: true, dragging: false };
}

const defaultCanvasMinimapStore = createStore<CanvasMinimapStoreState>(() =>
  createIdleCanvasMinimapState(),
);

export interface CanvasMinimapContextValue {
  store: StoreApi<CanvasMinimapStoreState>;
  toggle: () => void;
  collapse: () => void;
  setDragging: (dragging: boolean) => void;
  registerCancelDrag: (cancel: () => boolean) => () => void;
}

export const CanvasMinimapContext = createContext<CanvasMinimapContextValue>({
  store: defaultCanvasMinimapStore,
  toggle: () => {},
  collapse: () => {},
  setDragging: () => {},
  registerCancelDrag: () => () => {},
});

export function useExpandedVersionState(
  projectID: string,
  taskView: ProjectTaskView,
  nodes: readonly { id: string; selected?: boolean; data: { versionCount: number } }[],
  tasksReady = true,
): {
  expandedStore: StoreApi<ExpandedVersionStoreState>;
  getExpandedVersionNodeID: () => string | null;
  setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
  clearFreshBatchIfOutside: (nodeID: string, selectedTaskID: string) => void;
} {
  const trackerRef = useRef(createFreshBatchTrackerState(projectID));
  const expandedStore = useMemo(
    () =>
      createStore<ExpandedVersionStoreState>(() => ({
        expandedNodeID: null,
        freshBatchByNode: EMPTY_FRESH_BATCH_MAP,
      })),
    [],
  );
  const getExpandedVersionNodeID = useCallback(
    () => expandedStore.getState().expandedNodeID,
    [expandedStore],
  );
  const setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>> = useCallback(
    (update) => {
      const current = expandedStore.getState().expandedNodeID;
      const next = typeof update === "function" ? update(current) : update;
      if (current && current !== next) {
        clearFreshBatchEntry(expandedStore, trackerRef.current, current);
      }
      if (current === next) return;
      expandedStore.setState({ expandedNodeID: next });
    },
    [expandedStore],
  );
  const clearFreshBatchIfOutside = useCallback(
    (nodeID: string, selectedTaskID: string) => {
      clearFreshBatchEntry(expandedStore, trackerRef.current, nodeID, selectedTaskID);
    },
    [expandedStore],
  );

  useEffect(() => {
    const selectedNodes = nodes.filter((node) => node.selected);
    reconcileFreshBatchState({
      tracker: trackerRef.current,
      store: expandedStore,
      projectID,
      taskView,
      tasksReady,
      selectedNodeID: selectedNodes.length === 1 ? selectedNodes[0]!.id : null,
      versionCountFor: (nodeID) =>
        nodes.find((candidate) => candidate.id === nodeID)?.data.versionCount ?? 0,
    });
  }, [expandedStore, nodes, projectID, taskView, tasksReady]);

  return {
    expandedStore,
    getExpandedVersionNodeID,
    setExpandedVersionNodeID,
    clearFreshBatchIfOutside,
  };
}

const defaultExpandedStore = createStore<ExpandedVersionStoreState>(() => ({
  expandedNodeID: null,
}));

export interface VersionDragCandidate {
  readonly sourceNodeID: string;
  readonly kind: VersionKind;
  readonly version: NodeVersion;
  readonly pointerID: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly target: EventTarget | null;
  readonly onActivated: () => void;
}

export interface VersionSelectorContextValue {
  expandedStore: StoreApi<ExpandedVersionStoreState>;
  setExpandedNodeID: (nodeID: string | null) => void;
  onRequestSwitchVersion: (
    nodeID: string,
    version: NodeVersion,
    applyConfig: boolean,
    previewPlan?: ConfigPreviewPlan,
  ) => Promise<VersionSwitchResult>;
  onPreviewVersionConfig: (nodeID: string, versionID: string) => Promise<ConfigPreviewPlan>;
  onApplyVersionConfig: (nodeID: string, versionID: string) => Promise<VersionApplyOutcome>;
  onBranchVersion: (
    nodeID: string,
    version: NodeVersion,
    options: BranchVersionOptions,
  ) => Promise<VersionBranchOutcome>;
  onStartVersionDrag: (candidate: VersionDragCandidate) => void;
  onDeleteVersion: (nodeID: string, versionID: string) => Promise<VersionDeleteResult>;
  onRetryVersionConfig: (
    nodeID: string,
    version: NodeVersion,
    previewPlan?: ConfigPreviewPlan,
  ) => Promise<VersionApplyOutcome>;
  onRetryVersionCanvasReload: (nodeID: string) => Promise<VersionApplyOutcome>;
  onOpenVersionViewer: (
    nodeID: string,
    versionID: string,
    versions: NodeVersion[],
    selectedVersionID: string,
    returnFocus: HTMLElement | null,
  ) => void;
  onDirectSwitchError?: (message: string) => void;
  onVersionListChange: (nodeID: string, versions: NodeVersion[]) => void;
  onAudioDrawerResize: (nodeID: string, height: number | null) => void;
}

export interface VersionSelectorActionHandlers {
  setExpandedVersion: (nodeID: string | null) => void;
  onStartVersionDrag: (candidate: VersionDragCandidate) => void;
  onDirectSwitchError: (message: string) => void;
  onVersionListChange: (nodeID: string, versions: NodeVersion[]) => void;
  onAudioDrawerResize: (nodeID: string, height: number | null) => void;
  onOpenVersionViewer: (
    nodeID: string,
    versionID: string,
    versions: NodeVersion[],
    selectedVersionID: string,
    returnFocus: HTMLElement | null,
  ) => void;
  versionOps: {
    switchVersion: (nodeID: string, version: NodeVersion) => Promise<VersionSwitchResult>;
    switchVersionAndApplyConfig: (
      nodeID: string,
      version: NodeVersion,
      previewPlan?: ConfigPreviewPlan,
    ) => Promise<VersionSwitchResult>;
    previewVersionConfig: (nodeID: string, versionID: string) => Promise<ConfigPreviewPlan>;
    applyVersionConfig: (nodeID: string, versionID: string) => Promise<VersionApplyOutcome>;
    branchVersionToNode: (
      nodeID: string,
      version: NodeVersion,
      options: BranchVersionOptions,
    ) => Promise<VersionBranchOutcome>;
    deleteGenerationVersion: (nodeID: string, versionID: string) => Promise<VersionDeleteResult>;
    retryVersionConfig: (
      nodeID: string,
      version: NodeVersion,
      previewPlan?: ConfigPreviewPlan,
    ) => Promise<VersionApplyOutcome>;
    retryVersionCanvasReload: (nodeID: string) => Promise<VersionApplyOutcome>;
  };
}

export function createVersionSelectorContext(
  expandedStore: StoreApi<ExpandedVersionStoreState>,
  handlersRef: { readonly current: VersionSelectorActionHandlers },
): VersionSelectorContextValue {
  return {
    expandedStore,
    setExpandedNodeID: (nodeID) => handlersRef.current.setExpandedVersion(nodeID),
    onRequestSwitchVersion: (nodeID, version, applyConfig, previewPlan) =>
      applyConfig
        ? handlersRef.current.versionOps.switchVersionAndApplyConfig(nodeID, version, previewPlan)
        : handlersRef.current.versionOps.switchVersion(nodeID, version),
    onPreviewVersionConfig: (nodeID, versionID) =>
      handlersRef.current.versionOps.previewVersionConfig(nodeID, versionID),
    onApplyVersionConfig: (nodeID, versionID) =>
      handlersRef.current.versionOps.applyVersionConfig(nodeID, versionID),
    onBranchVersion: (nodeID, version, options) =>
      handlersRef.current.versionOps.branchVersionToNode(nodeID, version, options),
    onStartVersionDrag: (candidate) => handlersRef.current.onStartVersionDrag(candidate),
    onDeleteVersion: (nodeID, versionID) =>
      handlersRef.current.versionOps.deleteGenerationVersion(nodeID, versionID),
    onRetryVersionConfig: (nodeID, version, previewPlan) =>
      handlersRef.current.versionOps.retryVersionConfig(nodeID, version, previewPlan),
    onRetryVersionCanvasReload: (nodeID) =>
      handlersRef.current.versionOps.retryVersionCanvasReload(nodeID),
    onOpenVersionViewer: (nodeID, versionID, versions, selectedVersionID, returnFocus) =>
      handlersRef.current.onOpenVersionViewer(
        nodeID,
        versionID,
        versions,
        selectedVersionID,
        returnFocus,
      ),
    onDirectSwitchError: (message) => handlersRef.current.onDirectSwitchError(message),
    onVersionListChange: (nodeID, versions) =>
      handlersRef.current.onVersionListChange(nodeID, versions),
    onAudioDrawerResize: (nodeID, bottom) =>
      handlersRef.current.onAudioDrawerResize(nodeID, bottom),
  };
}

export const VersionSelectorContext = createContext<VersionSelectorContextValue>({
  expandedStore: defaultExpandedStore,
  setExpandedNodeID: () => {},
  onRequestSwitchVersion: async () => ({ apply: null }),
  onPreviewVersionConfig: async () => ({
    basis: { revision: 0, wire_signature: "[]" },
    preview: null,
  }),
  onApplyVersionConfig: async () => ({ status: "applied", message: "" }),
  onBranchVersion: async () => ({ status: "failed", message: "" }),
  onStartVersionDrag: () => {},
  onDeleteVersion: async () => ({ remaining: [], collapsed: true }),
  onRetryVersionConfig: async () => ({ status: "write-failed", message: "" }),
  onRetryVersionCanvasReload: async () => ({ status: "reload-failed", message: "" }),
  onOpenVersionViewer: () => {},
  onVersionListChange: () => {},
  onAudioDrawerResize: () => {},
});
