import { createContext } from "react";

export const TextDocumentContext = createContext<{
  body: (nodeID: string) => string | undefined;
  change: (nodeID: string, body: string) => void;
  flush: (nodeID: string) => void;
  revision: number;
}>({
  body: () => undefined,
  change: () => {},
  flush: () => {},
  revision: 0,
});

export const EditingTextContext = createContext<string | null>(null);

export const ReferenceContext = createContext<(source: string, target: string) => void>(() => {});

export const ReferenceSummaryContext = createContext<
  (sourceNodeID: string, sourceAssetID: string) => Promise<string>
>(async () => "待设置内容");

export const ReferenceSummaryRevisionContext = createContext(0);

export const PlaybackSuspensionContext = createContext<{
  suspended: boolean;
  selectedNodeID: string | null;
}>({ suspended: false, selectedNodeID: null });

export const NodeResizeContext = createContext<(nodeID: string) => void>(() => {});
