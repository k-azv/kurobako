import type { TaskSummary } from "@/mygo";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { AnimatePresence } from "motion/react";
import {
  NodeConfiguration,
  type SelectedNodeAnchor,
} from "@/features/configuration/NodeConfiguration";
import { CanvasPositionCoordinator } from "./canvasPositionCoordinator";
import { CanvasSaveCoordinator } from "./canvasSaveCoordinator";
import { type CanvasFlowNode } from "@/features/canvas/nodes/CanvasFlowNode";
import { CanvasContextMenu, type CanvasMenu } from "./CanvasContextMenu";
import { type SelectionMenuEdge } from "./canvasSelectionMenu";
import { type ProjectAssetCommit } from "./projectAssetPlacement";
import { LibraryModal } from "@/features/library/LibraryModal";
import { SavePromptDialog } from "@/features/library/SavePromptDialog";
import {
  SaveToLibraryDialog,
  type SaveToLibrarySource,
} from "@/features/library/SaveToLibraryDialog";
import { TextEditor, type TextEditorHandle, type TextEditorSourceRect } from "./TextEditor";
import type { NodeKind } from "@/components/nodeKinds";
import { type Asset, type AssetItem, type CanvasNode, type SavedPrompt } from "@/mygo";
import type { ApplyPromptOutcome } from "@/features/library/libraryTypes";
import { NodeDraftController } from "@/features/configuration/nodeDraftController";
import { type TaskAction, type TaskActionFailure } from "@/lib/taskState";
import type { TaskGenerationRetryRequest } from "@/features/configuration/NodeConfiguration";
import { type FlowInstance } from "./canvasViewState";
import type { CanvasNodeProjectionMap } from "./canvasNodeProjection";

interface RenderCanvasErrorsProps {
  error: string;
  positionError: string;
  failedDraftControllers: NodeDraftController[];
  draftVersion: number;
  saveCoordinator: CanvasSaveCoordinator;
  positionCoordinator: CanvasPositionCoordinator;
}

export function renderCanvasErrors({
  error,
  positionError,
  failedDraftControllers,
  draftVersion,
  saveCoordinator,
  positionCoordinator,
}: RenderCanvasErrorsProps): React.JSX.Element | null {
  return error || positionError || failedDraftControllers.length ? (
    <div
      className="canvas-error"
      role="alert"
      data-save-version={draftVersion}
      data-failed-assets={failedDraftControllers
        .flatMap((controller) => controller.snapshot.failedSave?.draft.references ?? [])
        .filter((slot) => slot.kind === "independent_asset")
        .map((slot) => slot.asset_id)
        .join(",")}
    >
      {error && !saveCoordinator.isTrackedDraftFailure(error) ? <span>{error}</span> : null}
      {positionError ? (
        <>
          <span>节点位置保存失败：{positionError}</span>
          <span className="canvas-error-actions">
            <button
              type="button"
              data-testid="retry-position-save"
              onClick={() => void positionCoordinator.retryFailedPositions().catch(() => {})}
            >
              重试保存位置
            </button>
          </span>
        </>
      ) : null}
      {failedDraftControllers.map((controller) => (
        <span key={controller.nodeID}>{controller.snapshot.failureError}</span>
      ))}
      {failedDraftControllers.length ? (
        <span className="canvas-error-actions">
          <button
            type="button"
            data-testid="retry-draft-save"
            onClick={() => void saveCoordinator.retryFailedDrafts()}
          >
            重试保存
          </button>
          <button
            type="button"
            data-testid="discard-draft-save"
            onClick={() => void saveCoordinator.discardFailedDrafts()}
          >
            放弃未保存修改
          </button>
        </span>
      ) : null}
    </div>
  ) : null;
}

interface RenderCanvasDialogsProps {
  configurationNode: string | null;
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
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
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
  nodeProjection: CanvasNodeProjectionMap;
  onFocusNode: (nodeID: string) => void;
  setLibraryOpen: Dispatch<SetStateAction<boolean>>;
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
  editing: {
    id: string;
    body: string;
    session: number;
    sourceRect: TextEditorSourceRect | null;
  } | null;
  textEditorRef: RefObject<TextEditorHandle | null>;
  nodesRef: RefObject<CanvasFlowNode[]>;
  saveCoordinator: CanvasSaveCoordinator;
  closeTextEditor: () => void;
}

export function renderCanvasDialogs(options: RenderCanvasDialogsProps): React.JSX.Element {
  const {
    libraryOpen,
    projectID,
    selectedLibraryNode,
    libraryCanvasNodes,
    nodeProjection,
    onFocusNode,
    setLibraryOpen,
    dropLibraryAsset,
    dropLibraryItem,
    dropSavedPrompt,
    addLibraryItemToCanvas,
    addProjectAssetToCanvas,
    applyLibraryPrompt,
    openLibraryViewer,
    openLibraryItemViewer,
    openSaveAsset,
    saveLibrarySource,
    setSaveLibrarySource,
    showNotice,
    savePromptSource,
    setSavePromptSource,
    editing,
    textEditorRef,
    nodesRef,
    saveCoordinator,
    closeTextEditor,
  } = options;
  return (
    <>
      {renderCanvasConfiguration(options)}
      <LibraryModal
        open={libraryOpen}
        projectID={projectID}
        selectedNode={selectedLibraryNode}
        canvasNodes={libraryCanvasNodes}
        nodeProjection={nodeProjection}
        onFocusNode={onFocusNode}
        onOpenChange={setLibraryOpen}
        onDropAsset={dropLibraryAsset}
        onDropLibraryItem={dropLibraryItem}
        onDropPrompt={dropSavedPrompt}
        onAddLibraryItem={addLibraryItemToCanvas}
        onAddProjectAsset={addProjectAssetToCanvas}
        onApplyPrompt={applyLibraryPrompt}
        onPreview={openLibraryViewer}
        onPreviewLibraryItem={openLibraryItemViewer}
        onSaveAsset={openSaveAsset}
      />
      <SaveToLibraryDialog
        open={Boolean(saveLibrarySource)}
        projectID={projectID}
        source={saveLibrarySource}
        onOpenChange={(next) => {
          if (!next) setSaveLibrarySource(null);
        }}
        onSaved={(item, destination) =>
          showNotice(
            destination
              ? `已保存「${item.name}」到${destination}`
              : `已保存「${item.name}」到资源库`,
          )
        }
      />
      <SavePromptDialog
        open={Boolean(savePromptSource)}
        projectID={projectID}
        sourceNodeID={savePromptSource?.nodeID ?? ""}
        sourceAssetID={savePromptSource?.assetID ?? ""}
        nodeKind={savePromptSource?.nodeKind ?? ""}
        onOpenChange={(next) => {
          if (!next) setSavePromptSource(null);
        }}
        onSaved={(prompt, destination) =>
          showNotice(
            destination
              ? `已保存提示词「${prompt.name}」到${destination}`
              : `已保存提示词「${prompt.name}」到资源库`,
          )
        }
      />
      <AnimatePresence>
        {editing ? (
          <TextEditor
            ref={textEditorRef}
            key={`${editing.id}-${editing.session}`}
            nodeID={editing.id}
            initialBody={editing.body}
            sourceRect={editing.sourceRect}
            readOnly={Boolean(
              nodesRef.current.find((node) => node.id === editing.id)?.data.taskLocked,
            )}
            onChange={(body) => saveCoordinator.stageText(editing.id, body)}
            onFlush={() => saveCoordinator.flushText(editing.id)}
            onClose={closeTextEditor}
          />
        ) : null}
      </AnimatePresence>
    </>
  );
}

interface RenderCanvasContextMenuProps {
  menu: CanvasMenu | null;
  nodeMenuRecord: CanvasNode | undefined;
  setMenu: Dispatch<SetStateAction<CanvasMenu | null>>;
  add: (kind: NodeKind, screenPoint?: { x: number; y: number }) => void;
  importLocal: (screenPoint?: { x: number; y: number }) => void;
  flow: RefObject<FlowInstance | null>;
  openViewer: (nodeID: string, metadataOpen?: boolean) => void;
  openSaveLibrary: (nodeID: string) => void;
  openSavePrompt: (nodeID: string) => void;
  chooseMedia: (nodeID: string) => void;
  exportMedia: (nodeID: string) => void;
  exportBusy: boolean;
  openTextEditor: (nodeID: string) => void;
  renameNodeFromMenu: (nodeID: string) => void;
  deleteNodes: (ids: string[], selectedEdges?: readonly SelectionMenuEdge[]) => void;
  changeReference: (source: string, target: string, connect: boolean) => Promise<void>;
}

export function renderCanvasContextMenu({
  menu,
  nodeMenuRecord,
  setMenu,
  add,
  importLocal,
  flow,
  openViewer,
  openSaveLibrary,
  openSavePrompt,
  chooseMedia,
  exportMedia,
  exportBusy,
  openTextEditor,
  renameNodeFromMenu,
  deleteNodes,
  changeReference,
}: RenderCanvasContextMenuProps): React.JSX.Element | null {
  return menu ? (
    <CanvasContextMenu
      menu={menu}
      record={nodeMenuRecord}
      onClose={() => setMenu(null)}
      onAdd={(kind) =>
        add(kind, menu.kind === "pane" ? { x: menu.clientX, y: menu.clientY } : undefined)
      }
      onImportLocal={() =>
        importLocal(menu.kind === "pane" ? { x: menu.clientX, y: menu.clientY } : undefined)
      }
      onFitView={() => {
        void flow.current?.fitView({
          padding: 0.2,
          duration: 220,
        });
      }}
      onPreview={openViewer}
      onMetadata={(nodeID) => openViewer(nodeID, true)}
      onSaveLibrary={openSaveLibrary}
      onSavePrompt={openSavePrompt}
      onReplace={chooseMedia}
      onExport={exportMedia}
      exportBusy={exportBusy}
      onEditText={openTextEditor}
      onRename={renameNodeFromMenu}
      onDeleteNodes={(ids) => deleteNodes(ids)}
      onDeleteSelection={(ids, selectedEdges) => deleteNodes(ids, selectedEdges)}
      onDisconnect={(source, target) => {
        void changeReference(source, target, false);
      }}
    />
  ) : null;
}

interface RenderCanvasConfigurationProps {
  configurationNode: string | null;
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
  setConfigurationNode: Dispatch<SetStateAction<string | null>>;
  closeCanvasLayer: () => void;
  registerPromptEditorFlush: (flush: (() => void) | null) => void;
}

function renderCanvasConfiguration({
  configurationNode,
  selectedAnchor,
  configurationController,
  projectID,
  dragging,
  configurationAnchorPending,
  configurationActiveTask,
  configurationFailureTask,
  configurationPendingTaskAction,
  configurationTaskActionError,
  configurationTaskActionErrorTask,
  onTaskAction,
  onDismissTaskActionError,
  generationRetryRequest,
  onRetryRequestHandled,
  run,
  setConfigurationNode,
  closeCanvasLayer,
  registerPromptEditorFlush,
}: RenderCanvasConfigurationProps) {
  return configurationNode &&
    selectedAnchor?.nodeID === configurationNode &&
    configurationController ? (
    <NodeConfiguration
      key={configurationNode}
      nodeID={configurationNode}
      projectID={projectID}
      anchor={selectedAnchor}
      controller={configurationController}
      suspended={dragging || configurationAnchorPending}
      activeTask={configurationActiveTask}
      failureTask={configurationFailureTask}
      taskActionError={configurationTaskActionError}
      taskActionErrorTask={configurationTaskActionErrorTask}
      onTaskActionErrorDismiss={onDismissTaskActionError}
      pendingTaskAction={configurationPendingTaskAction}
      onTaskAction={onTaskAction}
      retryRequest={
        generationRetryRequest?.nodeID === configurationNode ? generationRetryRequest : undefined
      }
      onRetryRequestHandled={onRetryRequestHandled}
      enqueue={(work) => run(work, false)}
      close={() => setConfigurationNode(null)}
      closeCanvasLayer={closeCanvasLayer}
      registerPromptEditorFlush={registerPromptEditorFlush}
    />
  ) : null;
}
