import { createContext } from "react";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { NodeVersion } from "@/api/client";
import type {
  VersionApplyOutcome,
  VersionDeleteResult,
  VersionSwitchResult,
} from "@/components/shared/workspaceContracts";
import type { ConfigPreviewPlan } from "@/lib/configOverwrite";
import type { CanvasPlaybackArbitrator, PlaybackFocusRegistry } from "./usePlaybackLifecycle";

export const TextDocumentContext = createContext<{
  body: (nodeID: string) => string | undefined;
  change: (nodeID: string, body: string) => void;
  flush: (nodeID: string) => void;
  revision: (nodeID: string) => number;
}>({
  body: () => undefined,
  change: () => {},
  flush: () => {},
  revision: () => 0,
});

export const EditingTextContext = createContext<string | null>(null);

export const MultiSelectionContext = createContext<ReadonlySet<string> | null>(null);

interface PlaybackSuspensionContextValue extends PlaybackFocusRegistry {
  suspended: boolean;
  selectedNodeID: string | null;
  arbitrator: CanvasPlaybackArbitrator;
}

const defaultPlaybackStore = createStore<{ readonly playingID: string | null }>(() => ({
  playingID: null,
}));

export const PlaybackSuspensionContext = createContext<PlaybackSuspensionContextValue>({
  suspended: false,
  selectedNodeID: null,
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

export interface ExpandedVersionStoreState {
  readonly expandedNodeID: string | null;
}

const defaultExpandedStore = createStore<ExpandedVersionStoreState>(() => ({
  expandedNodeID: null,
}));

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
  onDeleteVersion: async () => ({ remaining: [], collapsed: true }),
  onRetryVersionConfig: async () => ({ status: "write-failed", message: "" }),
  onRetryVersionCanvasReload: async () => ({ status: "reload-failed", message: "" }),
  onOpenVersionViewer: () => {},
  onVersionListChange: () => {},
  onAudioDrawerResize: () => {},
});
