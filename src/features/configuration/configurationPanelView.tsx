import type { FooterParameterPartition } from "@/features/configuration/draftHelpers";
import type { KeyedReferenceSlot } from "@/features/configuration/draftReferenceSlots";
import type { DraftControllerSnapshot } from "@/features/configuration/nodeDraftController";
import type { ProviderManagerHandle } from "@/features/providers/ProviderManagerContext";
import type { SensorDescriptor, SensorOptions } from "@dnd-kit/core";
import { useContext, type Dispatch, type RefObject, type SetStateAction } from "react";
import { type DragEndEvent, type DragStartEvent } from "@dnd-kit/core";
import { type ClipboardEvent as ReactClipboardEvent } from "react";
import { XIcon } from "@/components/ui/icons";
import { TaskFailureGuidance } from "@/components/tasks/TaskFeedback";
import { ConfigurationTaskBar } from "./ConfigurationTaskBar";
import { formatConfigurationError } from "./ConfigurationControls";
import { PromptEditor, type PromptEditorHandle } from "./PromptEditor";
import { ReferencePicker } from "./ReferencePicker";
import {
  MediaFiles,
  type AssetItem,
  type DraftReferenceAdmission,
  type ModelCapabilities,
  type Node,
  type NodeDraft,
  type ReferenceSlot,
  type TaskSummary,
} from "@/mygo";
import { hasDraggedFiles, mediaFileFrom } from "@/features/media/mediaAssets";
import { claimDomFileDrop, firstMediaPath } from "@/features/media/fileDrop";
import type { NodeDraftController } from "./nodeDraftController";
import {
  hasBlockingOverlay,
  isTextEntryTarget,
  isUndoShortcut,
  shouldIsolateOverlayUndo,
} from "@/lib/uiTargets";
import { type TaskAction, type TaskActionFailure } from "@/lib/taskState";
import { quotaIcons, quotaLabels, renderConfigurationReferences } from "./configurationReferences";
import { renderConfigurationFooter } from "./configurationFooter";
import { ConfigurationTextReferences } from "./ConfigurationTextReferences";
import { NodeNameContext } from "@/features/canvas/contexts";
import { NodeNameControl } from "@/features/canvas/nodes/NodeNameControl";
import type { ReferenceRoleSlot } from "./referenceAdmission";

interface RenderConfigurationWarningsProps {
  draft: NodeDraft | undefined;
  validationIssues: { errors: string[]; warnings: string[] };
  error: string;
  draftGateMessage: string;
  controllerState: DraftControllerSnapshot;
}

function renderConfigurationWarnings({
  draft,
  validationIssues,
  error,
  draftGateMessage,
  controllerState,
}: RenderConfigurationWarningsProps) {
  return draft?.warnings?.length ||
    draft?.errors?.length ||
    validationIssues.errors.length ||
    validationIssues.warnings.length ||
    error ||
    draftGateMessage ||
    controllerState.hasFailure ? (
    <div
      className="configuration-feedback"
      data-testid="configuration-feedback"
      role={error || draftGateMessage || controllerState.hasFailure ? "alert" : "status"}
    >
      {error ? <p>{error}</p> : null}
      {draftGateMessage ? <p>{draftGateMessage}</p> : null}
      {controllerState.failedSave ? <p>{controllerState.failedSave.error}</p> : null}
      {controllerState.failedUndoError && controllerState.failedUndoError !== error ? (
        <p>{controllerState.failedUndoError}</p>
      ) : null}
      {draft?.errors?.map((issue) => (
        <p key={issue}>{issue}</p>
      ))}
      {validationIssues.errors.map((issue) => (
        <p key={issue}>{issue}</p>
      ))}
      {draft?.warnings?.map((warning) => (
        <p key={warning}>{warning}</p>
      ))}
      {validationIssues.warnings.map((warning) => (
        <p key={warning}>{warning}</p>
      ))}
    </div>
  ) : null;
}

interface RenderConfigurationModeProps {
  nodeID: string;
  model: ModelCapabilities | undefined;
  draft: NodeDraft | undefined;
  readOnly: boolean;
  changeInputMode: (nextModeID: string) => void;
  quotaEntries: { kind: "image" | "video" | "audio"; used: number; maximum: number }[];
}

function ConfigurationModeRow({
  nodeID,
  model,
  draft,
  readOnly,
  changeInputMode,
  quotaEntries,
}: RenderConfigurationModeProps) {
  const { nameFor } = useContext(NodeNameContext);
  return (
    <div className="configuration-mode-row">
      <NodeNameControl nodeID={nodeID} name={nameFor(nodeID) ?? ""} surface="dock" />
      <div className="configuration-mode-tabs" role="group" aria-label="输入模式">
        {model?.modes.map((value) => (
          <button
            key={value.id}
            className={value.id === draft?.input_mode ? "is-active" : ""}
            type="button"
            aria-pressed={value.id === draft?.input_mode}
            disabled={readOnly}
            onClick={() => {
              if (!draft) return;
              changeInputMode(value.id);
            }}
          >
            {value.label}
          </button>
        ))}
      </div>
      {quotaEntries.length ? (
        <div className="configuration-quota" aria-label="参考素材配额">
          {quotaEntries.map((entry) => {
            const Icon = quotaIcons[entry.kind];
            return (
              <span
                key={entry.kind}
                className="quota-chip"
                aria-label={`${quotaLabels[entry.kind]} ${entry.used}/${entry.maximum}`}
              >
                <Icon size={12} aria-hidden="true" />
                <span>
                  {entry.used}/{entry.maximum}
                </span>
              </span>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

interface CreateConfigurationKeyHandlerProps {
  dock: RefObject<HTMLElement | null>;
  suspended: boolean;
  readOnly: boolean;
  undo: () => Promise<void>;
  pickerOpen: boolean;
  setPickerOpen: Dispatch<SetStateAction<boolean>>;
  modelPopoverOpen: boolean;
  setModelPopoverOpen: Dispatch<SetStateAction<boolean>>;
  providerManager: ProviderManagerHandle;
  closeCanvasLayerRef: RefObject<() => void>;
}

function createConfigurationKeyHandler({
  dock,
  suspended,
  readOnly,
  undo,
  pickerOpen,
  setPickerOpen,
  modelPopoverOpen,
  setModelPopoverOpen,
  providerManager,
  closeCanvasLayerRef,
}: CreateConfigurationKeyHandlerProps) {
  return (event: React.KeyboardEvent<HTMLElement>) => {
    if (shouldIsolateOverlayUndo(event.nativeEvent)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (
      hasBlockingOverlay(event.target) ||
      !(event.target instanceof Element && dock.current?.contains(event.target))
    ) {
      return;
    }
    if (suspended) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const textEntry = isTextEntryTarget(event.target);
    if (isUndoShortcut(event.nativeEvent)) {
      if (textEntry) return;
      event.preventDefault();
      event.stopPropagation();
      if (!readOnly) void undo();
      return;
    }
    if (event.key === "Escape") {
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      if (pickerOpen) setPickerOpen(false);
      else if (modelPopoverOpen) setModelPopoverOpen(false);
      else if (providerManager.isOpen) providerManager.closeProviderManager();
      else closeCanvasLayerRef.current();
      return;
    }
    if (!textEntry && (event.key === "Delete" || event.key === "Backspace")) {
      event.stopPropagation();
    }
  };
}

interface RenderNodeConfigurationInput {
  dock: RefObject<HTMLElement | null>;
  suspended: boolean;
  nodeID: string;
  controllerState: DraftControllerSnapshot;
  readOnly: boolean;
  anchorCenterX: number;
  layout: {
    left: number;
    top?: number;
    bottom?: number;
    width: number;
    maxHeight: number;
    placement: "above" | "below" | "viewport";
  };
  drawerTransition: boolean;
  addBrowserFile: (file: File) => Promise<void>;
  addLocalPath: (path: string) => Promise<void>;
  active: RefObject<boolean>;
  nodeDeleted: RefObject<boolean>;
  setError: Dispatch<SetStateAction<string>>;
  undo: () => Promise<void>;
  pickerOpen: boolean;
  setPickerOpen: Dispatch<SetStateAction<boolean>>;
  modelPopoverOpen: boolean;
  setModelPopoverOpen: Dispatch<SetStateAction<boolean>>;
  providerManager: ProviderManagerHandle;
  closeCanvasLayerRef: RefObject<() => void>;
  activeTask: TaskSummary | undefined;
  failureTask: TaskSummary | null;
  taskActions: TaskAction[];
  pendingTaskAction: TaskAction | undefined;
  onTaskAction: ((action: TaskAction, taskID: string) => Promise<void> | void) | undefined;
  taskActionError: TaskActionFailure | undefined;
  taskActionErrorTask: TaskSummary | undefined;
  onTaskActionErrorDismiss: (taskID: string) => void;
  model: ModelCapabilities | undefined;
  draft: NodeDraft | undefined;
  changeInputMode: (nextModeID: string) => void;
  quotaEntries: { kind: "image" | "video" | "audio"; used: number; maximum: number }[];
  dropHover: boolean;
  setDropHover: Dispatch<SetStateAction<boolean>>;
  acceptedKinds: Set<string>;
  remainingAcceptedKinds: string[];
  reservedKinds: Record<string, number>;
  referenceRoleSlots: ReferenceRoleSlot[];
  targetNodeName: string;
  modeLabel: string;
  referenceAdmission: DraftReferenceAdmission | undefined;
  referenceError: (kind: string) => string;
  mediaSlots: KeyedReferenceSlot[];
  sensors: SensorDescriptor<SensorOptions>[];
  dragStart: (event: DragStartEvent) => void;
  dragEnd: (event: DragEndEvent) => void;
  setActiveSlot: Dispatch<SetStateAction<string | null>>;
  slotKind: (slot: ReferenceSlot) => string;
  imageSlots: KeyedReferenceSlot[];
  roles: string[];
  roleKinds: Record<string, string[]>;
  orderedImageMode: boolean;
  changeReferenceRole: (id: string, role: string) => undefined;
  removeReferenceSlot: (id: string) => undefined;
  activeSlotValue: ReferenceSlot | undefined;
  textSlots: KeyedReferenceSlot[];
  sources: Record<string, Node>;
  removeTextReference: (sourceNodeID: string) => undefined;
  promptEditorRef: RefObject<PromptEditorHandle | null>;
  editPrompt: (nextPrompt: string) => void;
  noticeText: string;
  noticeTimer: RefObject<number | undefined>;
  setNotice: Dispatch<SetStateAction<string>>;
  controller: NodeDraftController;
  validationIssues: { errors: string[]; warnings: string[] };
  error: string;
  draftGateMessage: string;
  node: Node | undefined;
  changeNodeType: (kind: string) => void;
  modelDisplay: { name: string; provider: string };
  restoreDockFocus: () => void;
  models: ModelCapabilities[];
  changeModel: (providerID: string, modelID: string) => void;
  footerParameters: FooterParameterPartition;
  changeParameter: (key: string, value: string) => void;
  generate: () => Promise<void>;
  submitting: boolean;
  projectID: string;
  addAsset: (asset: { id: string; kind: string }) => Promise<void>;
  addLibraryItem: (item: AssetItem) => Promise<void>;
}

function dockStyle({ layout, anchorCenterX }: RenderNodeConfigurationInput, audio: boolean) {
  const horizontal = audio
    ? {
        "--configuration-audio-width": `${layout.width}px`,
        "--configuration-anchor-x": `${anchorCenterX}px`,
      }
    : { left: layout.left, width: layout.width };
  return { ...horizontal, top: layout.top, bottom: layout.bottom, maxHeight: layout.maxHeight };
}

function renderConfigurationTaskFeedback({
  activeTask,
  failureTask,
  taskActions,
  pendingTaskAction,
  onTaskAction,
  taskActionError,
  taskActionErrorTask,
  onTaskActionErrorDismiss,
  generate,
  providerManager,
  restoreDockFocus,
}: RenderNodeConfigurationInput): React.JSX.Element | null {
  const task = taskActionErrorTask ?? activeTask;
  if (task) {
    return (
      <ConfigurationTaskBar
        task={task}
        taskActions={task === activeTask ? taskActions : []}
        pendingTaskAction={pendingTaskAction}
        onTaskAction={onTaskAction}
        taskActionError={taskActionError}
        onTaskActionErrorDismiss={onTaskActionErrorDismiss}
      />
    );
  }
  if (!failureTask) return null;
  return (
    <TaskFailureGuidance
      compact
      task={failureTask}
      onResubmit={() => void generate()}
      onOpenProviders={() => providerManager.openProviderManager({ onClose: restoreDockFocus })}
    />
  );
}

export function renderNodeConfiguration(context: RenderNodeConfigurationInput): React.JSX.Element {
  const {
    dock,
    suspended,
    nodeID,
    controllerState,
    readOnly,
    layout,
    drawerTransition,
    noticeText,
    noticeTimer,
    setNotice,
    controller,
  } = context;

  const audio = context.node?.type === "audio";
  return (
    <aside
      ref={dock}
      className="node-configuration nodrag nowheel"
      role="dialog"
      aria-label="生成配置"
      aria-hidden={suspended}
      inert={suspended}
      data-testid="node-configuration-dock"
      data-node-id={nodeID}
      data-draft-pending={controllerState.pendingCount}
      data-draft-planning={controllerState.planning}
      data-draft-saving={controllerState.saving}
      data-draft-failed={controllerState.hasFailure}
      data-save-attempts={controllerState.saveAttempts}
      data-last-expected-revision={controllerState.lastExpectedRevision}
      data-read-only={readOnly ? "true" : "false"}
      data-placement={layout.placement}
      data-audio={audio || undefined}
      data-suspended={suspended}
      data-drawer-transition={drawerTransition ? "true" : "false"}
      tabIndex={-1}
      style={dockStyle(context, audio)}
      onPointerDown={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
      onDragOver={(event) => {
        if (hasDraggedFiles(event.dataTransfer)) {
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = readOnly ? "none" : "copy";
          return;
        }
        if (!readOnly) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onDrop={(event) => {
        if (hasDraggedFiles(event.dataTransfer)) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (!readOnly) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onPaste={createConfigurationPasteHandler(context)}
      onKeyDown={createConfigurationKeyHandler(context)}
    >
      {renderConfigurationTaskFeedback(context)}

      <ConfigurationModeRow
        nodeID={nodeID}
        model={context.model}
        draft={context.draft}
        readOnly={readOnly}
        changeInputMode={context.changeInputMode}
        quotaEntries={context.quotaEntries}
      />

      {renderConfigurationReferences(context)}

      {renderConfigurationPrompt(context)}

      {noticeText ? (
        <div className="configuration-notice" role="status" data-testid="configuration-notice">
          <span>{noticeText}</span>
          <button
            className="configuration-notice-close"
            type="button"
            data-testid="configuration-notice-close"
            aria-label="关闭提示"
            onClick={() => {
              if (noticeTimer.current) {
                clearTimeout(noticeTimer.current);
                noticeTimer.current = undefined;
              }
              setNotice("");
              controller.clearApplyNotice();
            }}
          >
            <XIcon size={10} />
          </button>
        </div>
      ) : null}

      {renderConfigurationWarnings(context)}

      {renderConfigurationFooter(context)}

      {renderReferencePicker(context)}
    </aside>
  );
}

function renderReferencePicker({
  pickerOpen,
  suspended,
  projectID,
  targetNodeName,
  modeLabel,
  referenceAdmission,
  reservedKinds,
  referenceRoleSlots,
  setPickerOpen,
  addAsset,
  addLibraryItem,
  addLocalPath,
}: RenderNodeConfigurationInput): React.JSX.Element {
  return (
    <ReferencePicker
      open={pickerOpen}
      suspended={suspended}
      projectID={projectID}
      targetNodeName={targetNodeName}
      modeLabel={modeLabel}
      referenceAdmission={referenceAdmission}
      reservedKinds={reservedKinds}
      referenceRoleSlots={referenceRoleSlots}
      onOpenChange={setPickerOpen}
      onChoose={addAsset}
      onChooseLibraryItem={addLibraryItem}
      onChoosePath={addLocalPath}
    />
  );
}

interface RenderConfigurationPromptProps {
  textSlots: KeyedReferenceSlot[];
  sources: Record<string, Node>;
  readOnly: boolean;
  removeTextReference: (sourceNodeID: string) => undefined;
  promptEditorRef: RefObject<PromptEditorHandle | null>;
  nodeID: string;
  controllerState: DraftControllerSnapshot;
  draft: NodeDraft | undefined;
  editPrompt: (nextPrompt: string) => void;
}

function renderConfigurationPrompt({
  textSlots,
  sources,
  readOnly,
  removeTextReference,
  promptEditorRef,
  nodeID,
  controllerState,
  draft,
  editPrompt,
}: RenderConfigurationPromptProps) {
  return (
    <div className="configuration-prompt-well">
      <ConfigurationTextReferences
        slots={textSlots}
        sources={sources}
        readOnly={readOnly}
        onRemove={removeTextReference}
      />
      <PromptEditor
        ref={promptEditorRef}
        nodeID={nodeID}
        resetKey={`${nodeID}:${controllerState.undoEpoch}:${controllerState.promptEpoch}`}
        value={draft?.prompt ?? ""}
        readOnly={readOnly}
        disabled={!draft}
        onChange={editPrompt}
      />
    </div>
  );
}

interface CreateConfigurationPasteHandlerProps {
  readOnly: boolean;
  addBrowserFile: (file: File) => Promise<void>;
  addLocalPath: (path: string) => Promise<void>;
  active: RefObject<boolean>;
  nodeDeleted: RefObject<boolean>;
  setError: Dispatch<SetStateAction<string>>;
}

function createConfigurationPasteHandler({
  readOnly,
  addBrowserFile,
  addLocalPath,
  active,
  nodeDeleted,
  setError,
}: CreateConfigurationPasteHandlerProps) {
  return (event: ReactClipboardEvent<HTMLElement>) => {
    if (readOnly) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (isTextEntryTarget(event.target) || hasBlockingOverlay(event.target)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const file = mediaFileFrom(event.clipboardData);
    if (file) {
      if (!claimDomFileDrop(undefined, [file.name])) {
        return;
      }
      void addBrowserFile(file);
      return;
    }
    void (async () => {
      const path = firstMediaPath(await MediaFiles.readClipboardMedia());
      if (path) await addLocalPath(path);
    })().catch((cause) => {
      if (active.current && !nodeDeleted.current) {
        setError(formatConfigurationError(cause));
      }
    });
  };
}
