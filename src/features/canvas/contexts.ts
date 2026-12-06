import { createContext } from "react";
import type { CanvasPlaybackArbitrator } from "./canvasPlaybackCoordinator";
import type { PlaybackFocusRegistry } from "./canvasPlaybackFocus";
import type {
  VersionApplyOutcome,
  VersionDeleteResult,
  VersionSwitchResult,
} from "./canvasVersionCoordinator";
import type { DraftPreviewPlan } from "@/features/configuration/draftOverwrite";
import type { NodeVersion } from "@/mygo";

export type NodeNameSurface = "floating" | "dock";

export interface NodeNameEditorState {
  nodeID: string;
  surface: NodeNameSurface;
  returnFocus: HTMLElement | null;
}

export interface NodeNameContextValue {
  subscribeEditor: (listener: () => void) => () => void;
  getEditor: () => NodeNameEditorState | null;
  nameFor: (nodeID: string) => string | undefined;
  beginRename: (nodeID: string, surface: NodeNameSurface, returnFocus: HTMLElement | null) => void;
  closeRename: (restoreFocus: boolean) => void;
  saveRename: (nodeID: string, name: string, restoreFocus: boolean) => Promise<boolean>;
}

const noopSubscribe = () => () => {};

export const NodeNameContext = createContext<NodeNameContextValue>({
  subscribeEditor: noopSubscribe,
  getEditor: () => null,
  nameFor: () => undefined,
  beginRename: () => {},
  closeRename: () => {},
  saveRename: async () => false,
});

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

interface PlaybackSuspensionContextValue extends PlaybackFocusRegistry {
  suspended: boolean;
  selectedNodeID: string | null;
  arbitrator: CanvasPlaybackArbitrator;
}

export const PlaybackSuspensionContext = createContext<PlaybackSuspensionContextValue>({
  suspended: false,
  selectedNodeID: null,
  arbitrator: {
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

export interface VersionSelectorContextValue {
  subscribeExpanded: (listener: () => void) => () => void;
  getExpandedNodeID: () => string | null;
  setExpandedNodeID: (nodeID: string | null) => void;
  onRequestSwitchVersion: (
    nodeID: string,
    version: NodeVersion,
    applyConfig: boolean,
    previewPlan?: DraftPreviewPlan,
  ) => Promise<VersionSwitchResult>;
  onPreviewVersionConfig: (nodeID: string, versionID: string) => Promise<DraftPreviewPlan>;
  onApplyVersionConfig: (nodeID: string, versionID: string) => Promise<VersionApplyOutcome>;
  onDeleteVersion: (nodeID: string, versionID: string) => Promise<VersionDeleteResult>;
  onRetryVersionConfig: (
    nodeID: string,
    version: NodeVersion,
    previewPlan?: DraftPreviewPlan,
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
  onAudioDrawerResize: (nodeID: string, bottom: number | null) => void;
}

export const VersionSelectorContext = createContext<VersionSelectorContextValue>({
  subscribeExpanded: noopSubscribe,
  getExpandedNodeID: () => null,
  setExpandedNodeID: () => {},
  onRequestSwitchVersion: async () => ({ apply: null }),
  onPreviewVersionConfig: async () => ({
    basis: { revision: 0, wires: [] },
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
