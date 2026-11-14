import { createContext } from "react";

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

export const PlaybackSuspensionContext = createContext<{
  suspended: boolean;
  selectedNodeID: string | null;
  playingNodeID: string | null;
  startPlayback: (nodeID: string) => void;
  reportPlayback: (nodeID: string) => void;
  finishPlayback: (nodeID: string) => void;
}>({
  suspended: false,
  selectedNodeID: null,
  playingNodeID: null,
  startPlayback: () => {},
  reportPlayback: () => {},
  finishPlayback: () => {},
});

export const NodeResizeContext = createContext<(nodeID: string) => void>(() => {});
