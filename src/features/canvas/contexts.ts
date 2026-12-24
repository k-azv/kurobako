import { createContext } from "react";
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
import {
  createIdleConnectionVisibilityState,
  type ConnectionVisibilityMode,
  type ConnectionVisibilityStoreState,
} from "./canvasConnectionVisibility";
import type { CanvasSearchMatch, CanvasSearchTarget } from "./canvasSearch";
import type { ResizeHandle } from "./nodeGeometry";
import type { CanvasPlaybackArbitrator, PlaybackFocusRegistry } from "./usePlaybackLifecycle";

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

interface PlaybackSuspensionContextValue extends PlaybackFocusRegistry {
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
  setDragging: (dragging: boolean) => void;
  registerCancelDrag: (cancel: () => boolean) => () => void;
}

export const CanvasMinimapContext = createContext<CanvasMinimapContextValue>({
  store: defaultCanvasMinimapStore,
  toggle: () => {},
  setDragging: () => {},
  registerCancelDrag: () => () => {},
});

export interface ExpandedVersionStoreState {
  readonly expandedNodeID: string | null;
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
  onVersionListChange: (nodeID: string, versions: NodeVersion[]) => void;
  onAudioDrawerResize: (nodeID: string, height: number | null) => void;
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
