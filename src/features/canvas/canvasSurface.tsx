import type { CanvasPlaybackArbitrator } from "./canvasPlaybackCoordinator";
import type { ConnectionLineComponentProps } from "@xyflow/react";
import type { TaskSummary } from "@/mygo";
import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { type Edge, type FinalConnectionState, type Viewport } from "@xyflow/react";
import { MediaViewer, type ViewerMedia } from "@/features/media/MediaViewer";
import { type SelectedNodeAnchor } from "@/features/configuration/NodeConfiguration";
import { CanvasPositionCoordinator } from "./canvasPositionCoordinator";
import { CanvasSaveCoordinator } from "./canvasSaveCoordinator";
import { type CanvasFlowNode } from "@/features/canvas/nodes/CanvasFlowNode";
import { type CanvasMenu } from "./CanvasContextMenu";
import { type SelectionMenuEdge } from "./canvasSelectionMenu";
import { CanvasToolbar } from "./CanvasToolbar";
import { type ProjectAssetCommit } from "./projectAssetPlacement";
import { type MenuAnchor } from "@/components/ui/menu";
import { type SaveToLibrarySource } from "@/features/library/SaveToLibraryDialog";
import { type TextEditorHandle, type TextEditorSourceRect } from "./TextEditor";
import {
  EditingTextContext,
  NodeResizeContext,
  PlaybackSuspensionContext,
  TextDocumentContext,
  VersionSelectorContext,
} from "./contexts";
import { type ConnectionDragState } from "./canvasConnection";
import type { NodeKind } from "@/components/nodeKinds";
import {
  type Asset,
  type AssetItem,
  type CanvasNode,
  type NodeVersion,
  type SavedPrompt,
} from "@/mygo";
import { NodeDraftController } from "@/features/configuration/nodeDraftController";
import { hasDraggedFiles } from "@/features/media/mediaAssets";
import { type TaskAction } from "@/lib/taskState";
import { type FlowInstance, type DragSession } from "./canvasViewState";
import { renderCanvasFlow } from "./canvasFlowSurface";
import { renderCanvasContextMenu, renderCanvasDialogs, renderCanvasErrors } from "./canvasOverlays";

export interface RenderCanvasInput {
  versionSelectorContext: {
    expandedNodeID: string | null;
    setExpandedNodeID: (nodeID: string | null) => void;
    onRequestSwitchVersion: (
      nodeID: string,
      version: NodeVersion,
      applyConfig: boolean,
    ) => Promise<void>;
    onApplyVersionConfig: (nodeID: string, versionID: string) => Promise<string>;
    onDeleteVersion: (nodeID: string, versionID: string) => Promise<void>;
    onAudioDrawerResize: (nodeID: string, bottom: number | null) => void;
  };
  textDocuments: {
    body: (id: string) => string | undefined;
    change: (id: string, body: string) => void;
    flush: (id: string) => void;
    revision: (id: string) => number;
  };
  editing: {
    id: string;
    body: string;
    session: number;
    sourceRect: TextEditorSourceRect | null;
  } | null;
  playbackSuspension: {
    suspended: boolean;
    selectedNodeID: string | null;
    arbitrator: CanvasPlaybackArbitrator;
    registerFocusListener: (listener: (suspended: boolean) => void) => () => void;
    registerPauseHandler: (pause: () => void) => () => void;
  };
  notifyNodeResize: (nodeID: string) => void;
  canvas: RefObject<HTMLDivElement | null>;
  openContextMenuFromKeyboard: (event: ReactKeyboardEvent<HTMLDivElement>) => boolean;
  paste: (event: React.ClipboardEvent<HTMLDivElement>) => void;
  drop: (event: ReactDragEvent<HTMLDivElement>) => void;
  nodes: CanvasFlowNode[];
  edges: Edge[];
  viewport: Viewport;
  flow: RefObject<FlowInstance | null>;
  scheduleAnchor: () => void;
  replaceNodes: (update: (current: CanvasFlowNode[]) => CanvasFlowNode[]) => void;
  setEdges: Dispatch<SetStateAction<Edge[]>>;
  connectionLineComponent: (
    props: ConnectionLineComponentProps<CanvasFlowNode>,
  ) => ReactElement | null;
  edgesRef: RefObject<Edge[]>;
  connectionDrag: RefObject<ConnectionDragState | null>;
  changeReference: (source: string, target: string, connect: boolean) => Promise<void>;
  finishConnection: (event: MouseEvent | TouchEvent, state: FinalConnectionState) => void;
  cancelConfigurationClick: () => void;
  expandedVersionNodeID: string | null;
  setExpandedVersionNodeID: Dispatch<SetStateAction<string | null>>;
  openTextEditor: (nodeID: string) => void;
  openViewer: (nodeID: string, metadataOpen?: boolean) => void;
  configurationNode: string | null;
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  configurationClick: RefObject<number | undefined>;
  nodesRef: RefObject<CanvasFlowNode[]>;
  setMenu: Dispatch<SetStateAction<CanvasMenu | null>>;
  nodeElement: (nodeID: string) => HTMLElement | null;
  edgeElement: (edgeID: string) => SVGGElement | null;
  selectionMenu: (
    selectedNodes: readonly { id: string }[],
    anchor: MenuAnchor,
    returnFocus: Element | null,
  ) => CanvasMenu;
  onMove: (_event: MouseEvent | TouchEvent | null, value: Viewport) => void;
  anchorFrame: RefObject<number | null>;
  promoteDraggedNodes: (nodeID: string) => Map<string, number>;
  dragSessions: RefObject<Map<string, DragSession>>;
  setConfigurationAnchorPending: Dispatch<SetStateAction<boolean>>;
  setDragging: Dispatch<SetStateAction<boolean>>;
  records: RefObject<CanvasNode[]>;
  positionCoordinator: CanvasPositionCoordinator;
  children: ReactNode;
  add: (kind: NodeKind, screenPoint?: { x: number; y: number }) => void;
  importLocal: (screenPoint?: { x: number; y: number }) => void;
  setLibraryOpen: Dispatch<SetStateAction<boolean>>;
  menu: CanvasMenu | null;
  nodeMenuRecord: CanvasNode | undefined;
  openSaveLibrary: (nodeID: string) => void;
  openSavePrompt: (nodeID: string) => void;
  chooseMedia: (nodeID: string) => void;
  exportMedia: (nodeID: string) => void;
  deleteNodes: (ids: string[], selectedEdges?: readonly SelectionMenuEdge[]) => void;
  viewer: ViewerMedia | null;
  setViewer: Dispatch<SetStateAction<ViewerMedia | null>>;
  exportViewerMedia: (value: ViewerMedia) => void;
  applyVersionConfig: (nodeID: string, versionID: string) => Promise<string>;
  selectedAnchor: SelectedNodeAnchor | null;
  configurationController: NodeDraftController | null;
  projectID: string;
  dragging: boolean;
  configurationAnchorPending: boolean;
  configurationActiveTask: TaskSummary | undefined;
  configurationFailureTask: TaskSummary | null;
  configurationPendingTaskAction: TaskAction | undefined;
  onTaskAction: (action: TaskAction, taskID: string) => Promise<void> | void;
  run: <Value>(work: () => Promise<Value>, reportError?: boolean) => Promise<Value>;
  closeCanvasLayer: () => void;
  registerPromptEditorFlush: (flush: (() => void) | null) => void;
  libraryOpen: boolean;
  selectedLibraryNode:
    | { nodeID: string; type: "text" | "image" | "video" | "audio"; taskLocked: boolean }
    | undefined;
  libraryCanvasNodes: {
    id: string;
    type: "text" | "image" | "video" | "audio";
    hasContent: boolean;
    taskLocked: boolean;
  }[];
  dropLibraryAsset: (
    asset: Asset,
    nodeID: string | undefined,
    point: { x: number; y: number },
    onCommitted?: ProjectAssetCommit,
  ) => Promise<void>;
  dropLibraryItem: (
    item: AssetItem,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => Promise<void>;
  dropSavedPrompt: (
    prompt: SavedPrompt,
    nodeID: string | undefined,
    point: { x: number; y: number },
  ) => Promise<void>;
  addLibraryItemToCanvas: (item: AssetItem) => Promise<void>;
  addProjectAssetToCanvas: (asset: Asset, onCommitted?: ProjectAssetCommit) => Promise<void>;
  applyLibraryPrompt: (prompt: SavedPrompt, nodeID: string | undefined) => Promise<void>;
  openLibraryViewer: (asset: Asset) => void;
  openLibraryItemViewer: (item: AssetItem) => void;
  openSaveAsset: (asset: Asset) => void;
  saveLibrarySource: SaveToLibrarySource | null;
  setSaveLibrarySource: Dispatch<SetStateAction<SaveToLibrarySource | null>>;
  showNotice: (text: string) => void;
  savePromptSource: { nodeID: string; assetID: string; nodeKind: string } | null;
  setSavePromptSource: Dispatch<
    SetStateAction<{ nodeID: string; assetID: string; nodeKind: string } | null>
  >;
  textEditorRef: RefObject<TextEditorHandle | null>;
  saveCoordinator: CanvasSaveCoordinator;
  closeTextEditor: () => void;
  notice: string;
  error: string;
  positionError: string;
  failedDraftControllers: NodeDraftController[];
  draftVersion: number;
}

export function renderCanvas(context: RenderCanvasInput): React.JSX.Element {
  const {
    versionSelectorContext,
    textDocuments,
    editing,
    playbackSuspension,
    notifyNodeResize,
    canvas,
    openContextMenuFromKeyboard,
    paste,
    drop,
    add,
    importLocal,
    setMenu,
    setLibraryOpen,
    viewer,
    setViewer,
    exportViewerMedia,
    applyVersionConfig,
    notice,
    error,
    positionError,
    failedDraftControllers,
  } = context;

  return (
    <VersionSelectorContext value={versionSelectorContext}>
      <TextDocumentContext value={textDocuments}>
        <EditingTextContext value={editing?.id ?? null}>
          <PlaybackSuspensionContext value={playbackSuspension}>
            <NodeResizeContext value={notifyNodeResize}>
              <div
                ref={canvas}
                className="ticket-canvas"
                tabIndex={0}
                onKeyDown={openContextMenuFromKeyboard}
                onPaste={paste}
                onDragOver={(event) => {
                  if (hasDraggedFiles(event.dataTransfer)) {
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "copy";
                  }
                }}
                onDrop={drop}
              >
                {renderCanvasFlow({ ...context, context })}

                <CanvasToolbar
                  onAdd={(kind) => add(kind)}
                  onImport={() => importLocal()}
                  onOpenLibrary={() => {
                    setMenu(null);
                    setLibraryOpen(true);
                  }}
                />

                {renderCanvasContextMenu(context)}

                {viewer ? (
                  <MediaViewer
                    value={viewer}
                    close={() => setViewer(null)}
                    exportMedia={() => exportViewerMedia(viewer)}
                    onApplyConfigToDraft={
                      viewer.nodeID && viewer.versionID
                        ? (versionID) => applyVersionConfig(viewer.nodeID!, versionID)
                        : undefined
                    }
                  />
                ) : null}
                {renderCanvasDialogs(context)}
                {notice && !error && !positionError && !failedDraftControllers.length ? (
                  <div className="canvas-notice" role="status" data-testid="canvas-notice">
                    {notice}
                  </div>
                ) : null}
                {renderCanvasErrors(context)}
              </div>
            </NodeResizeContext>
          </PlaybackSuspensionContext>
        </EditingTextContext>
      </TextDocumentContext>
    </VersionSelectorContext>
  );
}
