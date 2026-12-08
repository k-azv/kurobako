import type { ProviderManagerHandle } from "@/features/providers/ProviderManagerContext";
import {
  memo,
  type ClipboardEvent as ReactClipboardEvent,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { TaskFailureGuidance } from "@/components/tasks/TaskFeedback";
import { CircleAlert } from "@/components/ui/icons";
import { ConfigurationTaskBar } from "./ConfigurationTaskBar";
import { formatConfigurationError } from "./ConfigurationControls";
import type { DraftReadiness } from "./draftReadiness";
import { MediaFiles, type ModelCapabilities, type TaskSummary } from "@/mygo";
import { hasDraggedFiles, mediaFileFrom } from "@/features/media/mediaAssets";
import { claimDomFileDrop, firstMediaPath } from "@/features/media/fileDrop";
import {
  hasBlockingOverlay,
  isTextEntryTarget,
  isUndoShortcut,
  shouldIsolateOverlayUndo,
} from "@/lib/uiTargets";
import { type TaskAction, type TaskActionFailure } from "@/lib/taskState";
import { quotaIcons, quotaLabels } from "./configurationReferences";
import { NodeNameControl } from "@/features/canvas/nodes/NodeNameControl";
import type { ConfigurationDockLayout } from "./configurationPanelState";

export interface ConfigurationFeedbackProps {
  error: string;
  failedSaveError: string | undefined;
  failedUndoError: string | undefined;
}

export const ConfigurationFeedback = memo(function ConfigurationFeedback({
  error,
  failedSaveError,
  failedUndoError,
}: ConfigurationFeedbackProps): React.JSX.Element | null {
  const messages = [
    ...new Set(
      [error, failedSaveError ?? "", failedUndoError ?? ""]
        .map((message) => message.trim())
        .filter(Boolean),
    ),
  ];
  if (!messages.length) return null;
  return (
    <div className="configuration-feedback" data-testid="configuration-feedback" role="alert">
      {messages.map((message) => (
        <p key={message}>{message}</p>
      ))}
    </div>
  );
});

export interface ConfigurationWarningStripProps {
  warnings: string[];
}

export const ConfigurationWarningStrip = memo(function ConfigurationWarningStrip({
  warnings,
}: ConfigurationWarningStripProps): React.JSX.Element | null {
  if (!warnings.length) return null;
  return (
    <div className="configuration-warning" data-testid="configuration-warning" role="status">
      <CircleAlert size={12} aria-hidden="true" />
      <div className="configuration-warning-list">
        {warnings.map((warning) => (
          <p key={warning}>{warning}</p>
        ))}
      </div>
    </div>
  );
});

export interface ConfigurationModeRowProps {
  nodeID: string;
  nodeName: string;
  model: ModelCapabilities | undefined;
  inputMode: string | undefined;
  hasDraft: boolean;
  readOnly: boolean;
  readiness: DraftReadiness;
  changeInputMode: (nextModeID: string) => void;
  quotaEntries: { kind: "image" | "video" | "audio"; used: number; maximum: number }[];
}

export const ConfigurationModeRow = memo(function ConfigurationModeRow({
  nodeID,
  nodeName,
  model,
  inputMode,
  hasDraft,
  readOnly,
  readiness,
  changeInputMode,
  quotaEntries,
}: ConfigurationModeRowProps): React.JSX.Element {
  return (
    <div className="configuration-mode-row" data-generate-state={readiness.state}>
      <NodeNameControl nodeID={nodeID} name={nodeName} surface="dock" />
      <div className="configuration-mode-tabs" role="group" aria-label="输入模式">
        {model?.modes.map((value) => (
          <button
            key={value.id}
            className={value.id === inputMode ? "is-active" : ""}
            type="button"
            aria-pressed={value.id === inputMode}
            disabled={readOnly}
            onClick={() => {
              if (!hasDraft) return;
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
            const exceeded = entry.used > entry.maximum;
            return (
              <span
                key={entry.kind}
                className={`quota-chip${exceeded ? " is-exceeded" : ""}`}
                data-exceeded={exceeded ? "true" : undefined}
                title={
                  exceeded
                    ? `${quotaLabels[entry.kind]} ${entry.used}/${entry.maximum}，已超出上限`
                    : undefined
                }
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
});

export interface ConfigurationTaskFeedbackProps {
  activeTask: TaskSummary | undefined;
  failureTask: TaskSummary | null;
  taskActions: TaskAction[];
  pendingTaskAction: TaskAction | undefined;
  onTaskAction: ((action: TaskAction, taskID: string) => Promise<void> | void) | undefined;
  taskActionError: TaskActionFailure | undefined;
  taskActionErrorTask: TaskSummary | undefined;
  onTaskActionErrorDismiss: (taskID: string) => void;
  providerManager: ProviderManagerHandle;
  restoreDockFocus: () => void;
}

const EMPTY_ACTIONS: TaskAction[] = [];

export const ConfigurationTaskFeedback = memo(function ConfigurationTaskFeedback({
  activeTask,
  failureTask,
  taskActions,
  pendingTaskAction,
  onTaskAction,
  taskActionError,
  taskActionErrorTask,
  onTaskActionErrorDismiss,
  providerManager,
  restoreDockFocus,
}: ConfigurationTaskFeedbackProps): React.JSX.Element | null {
  const task = taskActionErrorTask ?? activeTask;
  if (task) {
    return (
      <ConfigurationTaskBar
        task={task}
        taskActions={task === activeTask ? taskActions : EMPTY_ACTIONS}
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
      onOpenProviders={() => providerManager.openProviderManager({ onClose: restoreDockFocus })}
    />
  );
});

export function dockStyle(
  layout: ConfigurationDockLayout,
  anchorCenterX: number,
  audio: boolean,
): Record<string, string | number | undefined> {
  const horizontal = audio
    ? {
        "--configuration-audio-width": `${layout.width}px`,
        "--configuration-anchor-x": `${anchorCenterX}px`,
      }
    : { left: layout.left, width: layout.width };
  return { ...horizontal, top: layout.top, bottom: layout.bottom, maxHeight: layout.maxHeight };
}

export interface CreateConfigurationKeyHandlerProps {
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

export function createConfigurationKeyHandler({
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
}: CreateConfigurationKeyHandlerProps): (event: React.KeyboardEvent<HTMLElement>) => void {
  return (event) => {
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

export interface CreateConfigurationPasteHandlerProps {
  readOnly: boolean;
  addBrowserFile: (file: File) => Promise<void>;
  addLocalPath: (path: string) => Promise<void>;
  sessionID: RefObject<number>;
  isCurrentSession: (session: number) => boolean;
  setError: Dispatch<SetStateAction<string>>;
}

export function createConfigurationPasteHandler({
  readOnly,
  addBrowserFile,
  addLocalPath,
  sessionID,
  isCurrentSession,
  setError,
}: CreateConfigurationPasteHandlerProps): (event: ReactClipboardEvent<HTMLElement>) => void {
  return (event) => {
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
    const session = sessionID.current;
    void (async () => {
      const path = firstMediaPath(await MediaFiles.readClipboardMedia());
      if (path && isCurrentSession(session)) await addLocalPath(path);
    })().catch((cause) => {
      if (isCurrentSession(session)) {
        setError(formatConfigurationError(cause));
      }
    });
  };
}

export function handleDockDragOver(event: React.DragEvent<HTMLElement>, readOnly: boolean): void {
  if (hasDraggedFiles(event.dataTransfer)) {
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = readOnly ? "none" : "copy";
    return;
  }
  if (!readOnly) return;
  event.preventDefault();
  event.stopPropagation();
}

export function handleDockDrop(event: React.DragEvent<HTMLElement>, readOnly: boolean): void {
  if (hasDraggedFiles(event.dataTransfer)) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (!readOnly) return;
  event.preventDefault();
  event.stopPropagation();
}
