import type { CanvasPlaybackArbitrator } from "./canvasPlaybackCoordinator";
import type { TaskSummary } from "@/mygo";
import type { Dispatch, ReactNode, RefObject, SetStateAction } from "react";
import { type DragEvent as ReactDragEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { MediaViewer, type ViewerMedia } from "@/features/media/MediaViewer";
import { MediaExportFeedback } from "@/features/media/MediaExportFeedback";
import type { MediaExportSnapshot } from "@/features/media/mediaExportCoordinator";
import {
  type SelectedNodeAnchor,
  type TaskGenerationRetryRequest,
} from "@/features/configuration/NodeConfiguration";
import { CanvasSaveCoordinator } from "./canvasSaveCoordinator";
import type {
  VersionApplyOutcome,
  VersionDeleteResult,
  VersionSwitchResult,
} from "./canvasVersionCoordinator";
import type { DraftPreviewPlan } from "@/features/configuration/draftOverwrite";
import { type CanvasMenu } from "./CanvasContextMenu";
import { type SelectionMenuEdge } from "./canvasSelectionMenu";
import { CanvasToolbar } from "./CanvasToolbar";
import { EmptyCanvasGuide } from "./EmptyCanvasGuide";
import { type ProjectAssetCommit } from "./projectAssetPlacement";
import { type SaveToLibrarySource } from "@/features/library/SaveToLibraryDialog";
import type { ApplyPromptOutcome } from "@/features/library/libraryTypes";
import { type TextEditorHandle, type TextEditorSourceRect } from "./TextEditor";
import {
  EditingTextContext,
  NodeNameContext,
  type NodeNameContextValue,
  NodeResizeContext,
  PlaybackSuspensionContext,
  TextDocumentContext,
  VersionSelectorContext,
} from "./contexts";
import type { NodeKind } from "@/components/nodeKinds";
import type { CanvasNodeProjectionMap } from "./canvasNodeProjection";
import {
  type Asset,
  type AssetItem,
  type CanvasNode,
  type NodeVersion,
  type SavedPrompt,
} from "@/mygo";
import { NodeDraftController } from "@/features/configuration/nodeDraftController";
import { hasDraggedFiles } from "@/features/media/mediaAssets";
import { type TaskAction, type TaskActionFailure } from "@/lib/taskState";
import { renderCanvasFlow, type RenderCanvasFlowInput } from "./canvasFlowSurface";
import { renderCanvasContextMenu, renderCanvasDialogs, renderCanvasErrors } from "./canvasOverlays";
import type { CanvasReadState } from "./canvasSyncCoordinator";

interface RenderCanvasInput extends RenderCanvasFlowInput {
  versionSelectorContext: {
    expandedNodeID: string | null;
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
  openContextMenuFromKeyboard: (event: ReactKeyboardEvent<HTMLDivElement>) => boolean;
  nodeNameContext: NodeNameContextValue;
  nodeProjection: CanvasNodeProjectionMap;
  onFocusNode: (nodeID: string) => void;
  renameNodeFromMenu: (nodeID: string) => void;
  paste: (event: React.ClipboardEvent<HTMLDivElement>) => void;
  drop: (event: ReactDragEvent<HTMLDivElement>) => void;
  add: (kind: NodeKind, screenPoint?: { x: number; y: number }) => Promise<string | null>;
  importLocal: (screenPoint?: { x: number; y: number }) => Promise<string | null>;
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
  exportState: MediaExportSnapshot;
  applyVersionConfig: (nodeID: string, versionID: string) => Promise<VersionApplyOutcome>;
  selectedAnchor: SelectedNodeAnchor | null;
  configurationController: NodeDraftController | null;
  projectID: string;
  dragging: boolean;
  configurationAnchorPending: boolean;
  configurationActiveTask: TaskSummary | undefined;
  configurationFailureTask: TaskSummary | null;
  configurationPendingTaskAction: TaskAction | undefined;
  configurationTaskActionError: TaskActionFailure | undefined;
  configurationTaskActionErrorTask: TaskSummary | undefined;
  onTaskAction: (action: TaskAction, taskID: string) => Promise<void> | void;
  onDismissTaskActionError: (taskID: string) => void;
  generationRetryRequest: TaskGenerationRetryRequest | null;
  onRetryRequestHandled: (requestID: number) => void;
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
  ) => Promise<ApplyPromptOutcome>;
  addLibraryItemToCanvas: (item: AssetItem) => Promise<void>;
  addProjectAssetToCanvas: (asset: Asset, onCommitted?: ProjectAssetCommit) => Promise<void>;
  applyLibraryPrompt: (
    prompt: SavedPrompt,
    nodeID: string | undefined,
  ) => Promise<ApplyPromptOutcome>;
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
  canvasReadState: CanvasReadState;
  onOnboardingNodeCreated: (nodeID: string) => void;
  failedDraftControllers: NodeDraftController[];
  draftVersion: number;
  draftOverwriteOverlay: ReactNode;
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
    nodeNameContext,
    renameNodeFromMenu,
    paste,
    drop,
    add,
    importLocal,
    nodes,
    setMenu,
    setLibraryOpen,
    viewer,
    setViewer,
    exportViewerMedia,
    exportState,
    applyVersionConfig,
    notice,
    error,
    positionError,
    canvasReadState,
    onOnboardingNodeCreated,
    failedDraftControllers,
    draftOverwriteOverlay,
  } = context;

  return (
    <NodeNameContext value={nodeNameContext}>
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
                  {renderCanvasFlow(context)}

                  {canvasReadState === "ready" && nodes.length === 0 ? (
                    <EmptyCanvasGuide
                      onAdd={async (kind) => {
                        const nodeID = await add(kind);
                        if (nodeID) onOnboardingNodeCreated(nodeID);
                      }}
                      onImport={async () => {
                        const nodeID = await importLocal();
                        if (nodeID) onOnboardingNodeCreated(nodeID);
                      }}
                    />
                  ) : null}

                  <CanvasToolbar
                    onAdd={(kind) => {
                      void add(kind);
                    }}
                    onImport={() => {
                      void importLocal();
                    }}
                    onOpenLibrary={() => {
                      setMenu(null);
                      setLibraryOpen(true);
                    }}
                  />

                  {renderCanvasContextMenu({
                    ...context,
                    renameNodeFromMenu,
                    exportBusy:
                      exportState.status === "choosing" || exportState.status === "writing",
                  })}

                  {viewer ? (
                    <MediaViewer
                      value={viewer}
                      close={() => setViewer(null)}
                      exportMedia={exportViewerMedia}
                      exportState={exportState}
                      versionSwitchFlow={versionSelectorContext}
                      onApplyConfigToDraft={
                        viewer.nodeID && viewer.versionID
                          ? (versionID) => applyVersionConfig(viewer.nodeID!, versionID)
                          : undefined
                      }
                    />
                  ) : null}
                  {!viewer ? <MediaExportFeedback state={exportState} placement="canvas" /> : null}
                  {renderCanvasDialogs(context)}
                  {draftOverwriteOverlay}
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
    </NodeNameContext>
  );
}
