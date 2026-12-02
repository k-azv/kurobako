import type { FooterParameterPartition } from "@/features/configuration/draftHelpers";
import type { KeyedReferenceSlot } from "@/features/configuration/draftReferenceSlots";
import type { DraftControllerSnapshot } from "@/features/configuration/nodeDraftController";
import type { ProviderManagerHandle } from "@/features/providers/ProviderManagerContext";
import type { SensorDescriptor, SensorOptions } from "@dnd-kit/core";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { type DragEndEvent, type DragStartEvent } from "@dnd-kit/core";
import { type ClipboardEvent as ReactClipboardEvent } from "react";
import { CircleAlert, LoaderCircle, XIcon } from "@/components/ui/icons";
import { formatConfigurationError } from "./ConfigurationControls";
import { PromptEditor, type PromptEditorHandle } from "./PromptEditor";
import { ReferencePicker } from "./ReferencePicker";
import {
  MediaFiles,
  type AssetItem,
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
import { TASK_ACTION_LABELS, taskStatusLabel, type TaskAction } from "@/lib/taskState";
import { quotaIcons, quotaLabels, renderConfigurationReferences } from "./configurationReferences";
import { renderConfigurationFooter } from "./configurationFooter";

function summary(value?: string) {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "文本节点";
  return text.length > 24 ? `${text.slice(0, 24)}…` : text;
}

interface RenderConfigurationWarningsProps {
  draft: NodeDraft | undefined;
  validationIssues: { errors: string[]; warnings: string[] };
  error: string;
  draftGateMessage: string;
  failureMessage: string;
  controllerState: DraftControllerSnapshot;
}

function renderConfigurationWarnings({
  draft,
  validationIssues,
  error,
  draftGateMessage,
  failureMessage,
  controllerState,
}: RenderConfigurationWarningsProps) {
  return draft?.warnings?.length ||
    draft?.errors?.length ||
    validationIssues.errors.length ||
    validationIssues.warnings.length ||
    error ||
    draftGateMessage ||
    failureMessage ||
    controllerState.hasFailure ? (
    <div
      className="configuration-feedback"
      data-testid="configuration-feedback"
      role={
        error || draftGateMessage || failureMessage || controllerState.hasFailure
          ? "alert"
          : "status"
      }
    >
      {failureMessage ? <p data-testid="configuration-task-failure">{failureMessage}</p> : null}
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
  model: ModelCapabilities | undefined;
  draft: NodeDraft | undefined;
  readOnly: boolean;
  changeInputMode: (nextModeID: string) => void;
  quotaEntries: { kind: "image" | "video" | "audio"; used: number; maximum: number }[];
}

function renderConfigurationMode({
  model,
  draft,
  readOnly,
  changeInputMode,
  quotaEntries,
}: RenderConfigurationModeProps) {
  return (
    <div className="configuration-mode-row">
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

interface RenderConfigurationTaskProps {
  activeTask: TaskSummary | undefined;
  taskActions: TaskAction[];
  pendingTaskAction: TaskAction | undefined;
  onTaskAction: ((action: TaskAction, taskID: string) => Promise<void> | void) | undefined;
}

function renderConfigurationTask({
  activeTask,
  taskActions,
  pendingTaskAction,
  onTaskAction,
}: RenderConfigurationTaskProps) {
  return activeTask ? (
    <div
      className="configuration-task-bar"
      data-testid="configuration-task-bar"
      data-task-status={activeTask.status}
      aria-live="polite"
    >
      <span className="configuration-task-status">
        {activeTask.status === "uncertain" ? (
          <CircleAlert size={13} />
        ) : (
          <LoaderCircle className="spin" size={13} />
        )}
        <span>{taskStatusLabel(activeTask)}</span>
        {activeTask.status === "uncertain" && activeTask.error_message ? (
          <span className="configuration-task-reason" title={activeTask.error_message}>
            {activeTask.error_message}
          </span>
        ) : null}
      </span>
      {taskActions.length ? (
        <span className="configuration-task-actions">
          {taskActions.map((action) => {
            const pending = pendingTaskAction === action;
            return (
              <button
                key={action}
                type="button"
                data-testid={`dock-task-action-${action}`}
                disabled={pendingTaskAction !== undefined || !onTaskAction}
                onClick={() => {
                  void onTaskAction?.(action, activeTask.id);
                }}
              >
                {pending ? <LoaderCircle className="spin" size={11} /> : null}
                <span>{TASK_ACTION_LABELS[action]}</span>
              </button>
            );
          })}
        </span>
      ) : null}
    </div>
  ) : null;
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

export interface RenderNodeConfigurationInput {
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
  taskActions: TaskAction[];
  pendingTaskAction: TaskAction | undefined;
  onTaskAction: ((action: TaskAction, taskID: string) => Promise<void> | void) | undefined;
  model: ModelCapabilities | undefined;
  draft: NodeDraft | undefined;
  changeInputMode: (nextModeID: string) => void;
  quotaEntries: { kind: "image" | "video" | "audio"; used: number; maximum: number }[];
  dropHover: boolean;
  setDropHover: Dispatch<SetStateAction<boolean>>;
  acceptedKinds: Set<string>;
  remainingAcceptedKinds: string[];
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
  failureMessage: string;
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
    pickerOpen,
    projectID,
    acceptedKinds,
    referenceError,
    setPickerOpen,
    addAsset,
    addLibraryItem,
    addLocalPath,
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
      {renderConfigurationTask(context)}

      {renderConfigurationMode(context)}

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

      {renderConfigurationFooter({ ...context, context })}

      <ReferencePicker
        open={pickerOpen}
        suspended={suspended}
        projectID={projectID}
        acceptedKinds={acceptedKinds}
        kindError={referenceError}
        onOpenChange={setPickerOpen}
        onChoose={addAsset}
        onChooseLibraryItem={addLibraryItem}
        onChoosePath={addLocalPath}
      />
    </aside>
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
      {textSlots.length ? (
        <div className="configuration-text-references">
          {textSlots.map(({ slot, id }) => (
            <span key={id} className="configuration-text-pill">
              <b aria-hidden="true">T</b>
              <span>{summary(sources[slot.source_node_id]?.text_body)}</span>
              <button
                type="button"
                aria-label="断开文本引用"
                title="断开文本引用"
                disabled={readOnly}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={() => removeTextReference(slot.source_node_id)}
              >
                <XIcon size={11} />
              </button>
            </span>
          ))}
        </div>
      ) : null}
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
