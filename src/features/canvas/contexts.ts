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

export const VersionSelectorContext = createContext<{
  expandedNodeID: string | null;
  setExpandedNodeID: (nodeID: string | null) => void;
  onRequestSwitchVersion: (
    nodeID: string,
    version: NodeVersion,
    applyConfig: boolean,
    previewRevision?: number,
  ) => Promise<VersionSwitchResult>;
  onPreviewVersionConfig: (nodeID: string, versionID: string) => Promise<DraftPreviewPlan>;
  onApplyVersionConfig: (nodeID: string, versionID: string) => Promise<VersionApplyOutcome>;
  onDeleteVersion: (nodeID: string, versionID: string) => Promise<VersionDeleteResult>;
  onRetryVersionConfig: (
    nodeID: string,
    version: NodeVersion,
    previewRevision?: number,
  ) => Promise<VersionApplyOutcome>;
  onRetryVersionCanvasReload: (nodeID: string) => Promise<VersionApplyOutcome>;
  onAudioDrawerResize: (nodeID: string, bottom: number | null) => void;
}>({
  expandedNodeID: null,
  setExpandedNodeID: () => {},
  onRequestSwitchVersion: async () => ({
    version: {
      id: "",
      project_id: "",
      node_id: "",
      task_id: "",
      version_number: 0,
      output_asset_id: "",
      created_at: 0,
      selected: false,
    },
    selectionChanged: false,
    apply: null,
  }),
  onPreviewVersionConfig: async () => ({ draftRevision: 0, preview: null }),
  onApplyVersionConfig: async () => ({ status: "applied", message: "" }),
  onDeleteVersion: async () => ({ status: "deleted", remaining: [], collapsed: true }),
  onRetryVersionConfig: async () => ({ status: "write-failed", message: "" }),
  onRetryVersionCanvasReload: async () => ({ status: "reload-failed", message: "" }),
  onAudioDrawerResize: () => {},
});
