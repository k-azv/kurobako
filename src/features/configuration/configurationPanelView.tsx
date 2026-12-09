import {
  memo,
  useEffect,
  type ClipboardEvent as ReactClipboardEvent,
  type Dispatch,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import { onFileDrop } from "mygo-runtime";
import { TaskActionErrorNotice, TaskFailureGuidance } from "@/components/tasks/TaskFeedback";
import { CircleAlert, LoaderCircle, RotateCcw, XIcon } from "@/components/ui/icons";
import { api, type ModelCapabilities, type Node, type TaskSummary } from "@/api/client";
import { NodeNameControl } from "@/components/shared/NodeNameControl";
import {
  useProviderManager,
  type ProviderManagerHandle,
} from "@/components/shared/providerManagerContext";
import {
  claimDesktopFileDrop,
  claimDomFileDrop,
  firstMediaPath,
  isReferenceDropPoint,
} from "@/lib/fileDrop";
import { hasDraggedFiles, mediaFileFrom } from "@/lib/mediaAssets";
import {
  TASK_ACTION_LABELS,
  isTerminalTaskStatus,
  taskStatusLabel,
  type TaskAction,
  type TaskActionFailure,
} from "@/lib/taskState";
import {
  hasBlockingOverlay,
  isTextEntryTarget,
  isUndoShortcut,
  shouldIsolateOverlayUndo,
} from "@/lib/uiTargets";
import { formatConfigurationError } from "./ConfigurationControls";
import {
  LinkedReferenceBadge,
  quotaIcons,
  quotaLabels,
  type KeyedReferenceSlot,
} from "./configurationReferences";
import type { ConfigurationDockLayout, DraftReadiness } from "./draftFormHelpers";

export interface ConfigurationTaskBarProps {
  task: TaskSummary;
  taskActions: TaskAction[];
  pendingTaskAction: TaskAction | undefined;
  onTaskAction: ((action: TaskAction, taskID: string) => Promise<void> | void) | undefined;
  taskActionError?: TaskActionFailure;
  onTaskActionErrorDismiss: (taskID: string) => void;
}

export const ConfigurationTaskBar = memo(function ConfigurationTaskBar({
  task,
  taskActions,
  pendingTaskAction,
  onTaskAction,
  taskActionError,
  onTaskActionErrorDismiss,
}: ConfigurationTaskBarProps): ReactElement {
  return (
    <div
      className="configuration-task-bar"
      data-testid="configuration-task-bar"
      data-task-status={task.status}
      aria-live="polite"
    >
      <div className="configuration-task-row">
        <span className="configuration-task-status">
          {task.status === "uncertain" || isTerminalTaskStatus(task.status) ? (
            <CircleAlert size={13} />
          ) : (
            <LoaderCircle className="spin" size={13} />
          )}
          <span>{taskStatusLabel(task)}</span>
          {task.status === "uncertain" && task.error_message ? (
            <span className="configuration-task-reason" title={task.error_message}>
              {task.error_message}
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
                    void onTaskAction?.(action, task.id);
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
      {taskActionError ? (
        <TaskActionErrorNotice
          compact
          task={task}
          failure={taskActionError}
          pendingAction={pendingTaskAction}
          onRetry={(action, taskID) => {
            void onTaskAction?.(action, taskID);
          }}
          onDismiss={onTaskActionErrorDismiss}
        />
      ) : null}
    </div>
  );
});

export interface ConfigurationTextReferencesProps {
  slots: KeyedReferenceSlot[];
  sources: Record<string, Node>;
  readOnly: boolean;
  onRemove: (sourceNodeID: string) => void;
}

export const ConfigurationTextReferences = memo(function ConfigurationTextReferences({
  slots,
  sources,
  readOnly,
  onRemove,
}: ConfigurationTextReferencesProps): ReactElement | null {
  if (slots.length === 0) return null;
  return (
    <div className="configuration-text-references">
      {slots.map(({ slot, id }) => (
        <span key={id} className="configuration-text-pill">
          <b aria-hidden="true">T</b>
          <LinkedReferenceBadge kind={slot.kind} />
          <span>{summarizeTextSource(sources[slot.source_node_id]?.text_body)}</span>
          <button
            type="button"
            aria-label="断开文本引用"
            title="断开文本引用"
            disabled={readOnly}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={() => onRemove(slot.source_node_id)}
          >
            <XIcon size={11} />
          </button>
        </span>
      ))}
    </div>
  );
});

function summarizeTextSource(value?: string): string {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "文本节点";
  return text.length > 24 ? `${text.slice(0, 24)}…` : text;
}

export interface ConfigurationFeedbackProps {
  error: string;
  saveError?: string | null;
  onRetrySave?: () => void;
  onRetryMutation?: () => void;
  retryMutationLabel?: string;
  onDismissError?: () => void;
}

export const ConfigurationFeedback = memo(function ConfigurationFeedback({
  error,
  saveError,
  onRetrySave,
  onRetryMutation,
  retryMutationLabel,
  onDismissError,
}: ConfigurationFeedbackProps): ReactElement | null {
  const messages = [
    ...new Set([error, saveError ?? ""].map((message) => message.trim()).filter(Boolean)),
  ];
  if (!messages.length) return null;
  return (
    <div className="configuration-feedback" data-testid="configuration-feedback" role="alert">
      {messages.map((message) => (
        <p key={message}>{message}</p>
      ))}
      {saveError && onRetrySave ? (
        <button
          type="button"
          className="configuration-retry-save"
          data-testid="retry-draft-save"
          onClick={onRetrySave}
        >
          <RotateCcw size={12} aria-hidden="true" />
          重试保存
        </button>
      ) : null}
      {error && onRetryMutation ? (
        <button
          type="button"
          className="configuration-retry-save"
          data-testid="retry-mutation-error"
          onClick={onRetryMutation}
        >
          <RotateCcw size={12} aria-hidden="true" />
          {retryMutationLabel ?? "重试"}
        </button>
      ) : null}
      {error && onDismissError ? (
        <button
          type="button"
          className="configuration-retry-save"
          data-testid="clear-mutation-error"
          onClick={onDismissError}
        >
          <XIcon size={12} aria-hidden="true" />
          清除
        </button>
      ) : null}
    </div>
  );
});

export interface ConfigurationWarningStripProps {
  warnings: string[];
}

export const ConfigurationWarningStrip = memo(function ConfigurationWarningStrip({
  warnings,
}: ConfigurationWarningStripProps): ReactElement | null {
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
}: ConfigurationModeRowProps): ReactElement {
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
  onOpenProviders: () => void;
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
  onOpenProviders,
}: ConfigurationTaskFeedbackProps): ReactElement | null {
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
  return <TaskFailureGuidance compact task={failureTask} onOpenProviders={onOpenProviders} />;
});

export interface ConfigurationNoticeProps {
  noticeText: string;
  onClose: () => void;
}

export function ConfigurationNotice({
  noticeText,
  onClose,
}: ConfigurationNoticeProps): ReactElement | null {
  if (!noticeText) return null;
  return (
    <div className="configuration-notice" role="status" data-testid="configuration-notice">
      <span>{noticeText}</span>
      <button
        className="configuration-notice-close"
        type="button"
        data-testid="configuration-notice-close"
        aria-label="关闭提示"
        onClick={onClose}
      >
        <XIcon size={10} />
      </button>
    </div>
  );
}

export interface ConfigurationDockShellProps {
  dock: RefObject<HTMLElement | null>;
  nodeID: string;
  audio: boolean;
  suspended: boolean;
  readOnly: boolean;
  isDirty: boolean;
  isSaving: boolean;
  hasFailure: boolean;
  drawerTransition: boolean;
  layout: ConfigurationDockLayout;
  anchorCenterX: number;
  readOnlyRef: RefObject<boolean>;
  suspendedRef: RefObject<boolean>;
  sessionID: RefObject<number>;
  isCurrentSession: (session: number) => boolean;
  pickerOpen: boolean;
  setPickerOpen: Dispatch<SetStateAction<boolean>>;
  modelPopoverOpen: boolean;
  setModelPopoverOpen: Dispatch<SetStateAction<boolean>>;
  closeCanvasLayerRef: RefObject<() => void>;
  restoreDockFocus: () => void;
  onUndo?: () => Promise<void>;
  addBrowserFile: (file: File) => Promise<void>;
  addLocalPath: (path: string) => Promise<void>;
  addLocalPathRef: RefObject<(path: string) => Promise<void>>;
  setError: Dispatch<SetStateAction<string>>;
  children: (helpers: { onOpenProviders: () => void }) => ReactNode;
}

export function ConfigurationDockShell({
  dock,
  nodeID,
  audio,
  suspended,
  readOnly,
  isDirty,
  isSaving,
  hasFailure,
  drawerTransition,
  layout,
  anchorCenterX,
  readOnlyRef,
  suspendedRef,
  sessionID,
  isCurrentSession,
  pickerOpen,
  setPickerOpen,
  modelPopoverOpen,
  setModelPopoverOpen,
  closeCanvasLayerRef,
  restoreDockFocus,
  onUndo,
  addBrowserFile,
  addLocalPath,
  addLocalPathRef,
  setError,
  children,
}: ConfigurationDockShellProps): ReactElement {
  const providerManager = useProviderManager();

  useEffect(() => {
    return onFileDrop((drop) => {
      if (hasBlockingOverlay()) return;
      if (
        readOnlyRef.current ||
        suspendedRef.current ||
        !isReferenceDropPoint(drop.x, drop.y, dock.current)
      ) {
        return;
      }
      const path = firstMediaPath(drop.paths);
      if (!path || !claimDesktopFileDrop(drop)) return;
      const session = sessionID.current;
      void addLocalPathRef.current(path).catch((cause) => {
        if (isCurrentSession(session)) {
          setError(formatConfigurationError(cause));
        }
      });
    });
  }, [addLocalPathRef, dock, isCurrentSession, readOnlyRef, sessionID, setError, suspendedRef]);

  const onOpenProviders = () => {
    providerManager.openProviderManager({ onClose: restoreDockFocus });
  };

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
      data-draft-dirty={isDirty}
      data-draft-saving={isSaving}
      data-draft-failed={hasFailure}
      data-read-only={readOnly ? "true" : "false"}
      data-placement={layout.placement}
      data-audio={audio || undefined}
      data-suspended={suspended}
      data-drawer-transition={drawerTransition ? "true" : "false"}
      tabIndex={-1}
      style={dockStyle(layout, anchorCenterX, audio)}
      onPointerDown={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
      onDragOver={(event) => handleDockDragOver(event, readOnly)}
      onDrop={(event) => handleDockDrop(event, readOnly)}
      onPaste={(event) =>
        handleDockPaste(event, {
          readOnly,
          addBrowserFile,
          addLocalPath,
          sessionID,
          isCurrentSession,
          setError,
        })
      }
      onKeyDown={(event) =>
        handleDockKeyDown(event, {
          dock,
          suspended,
          readOnly,
          onUndo,
          pickerOpen,
          setPickerOpen,
          modelPopoverOpen,
          setModelPopoverOpen,
          providerManager,
          closeCanvasLayerRef,
          sessionID,
          isCurrentSession,
          setError,
        })
      }
    >
      {children({ onOpenProviders })}
    </aside>
  );
}

function dockStyle(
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

function handleDockKeyDown(
  event: ReactKeyboardEvent<HTMLElement>,
  context: {
    dock: RefObject<HTMLElement | null>;
    suspended: boolean;
    readOnly: boolean;
    onUndo?: () => Promise<void>;
    pickerOpen: boolean;
    setPickerOpen: Dispatch<SetStateAction<boolean>>;
    modelPopoverOpen: boolean;
    setModelPopoverOpen: Dispatch<SetStateAction<boolean>>;
    providerManager: ProviderManagerHandle;
    closeCanvasLayerRef: RefObject<() => void>;
    sessionID: RefObject<number>;
    isCurrentSession: (session: number) => boolean;
    setError: Dispatch<SetStateAction<string>>;
  },
): void {
  if (shouldIsolateOverlayUndo(event.nativeEvent)) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (
    hasBlockingOverlay(event.target) ||
    !(event.target instanceof Element && context.dock.current?.contains(event.target))
  ) {
    return;
  }
  if (context.suspended) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  const textEntry = isTextEntryTarget(event.target);
  if (isUndoShortcut(event.nativeEvent)) {
    if (textEntry) return;
    event.preventDefault();
    event.stopPropagation();
    if (!context.readOnly && context.onUndo) {
      const session = context.sessionID.current;
      void context.onUndo().catch((cause) => {
        if (context.isCurrentSession(session)) {
          context.setError(formatConfigurationError(cause));
        }
      });
    }
    return;
  }
  if (event.key === "Escape") {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    if (context.pickerOpen) context.setPickerOpen(false);
    else if (context.modelPopoverOpen) context.setModelPopoverOpen(false);
    else if (context.providerManager.isOpen) context.providerManager.closeProviderManager();
    else context.closeCanvasLayerRef.current();
    return;
  }
  if (!textEntry && (event.key === "Delete" || event.key === "Backspace")) {
    event.stopPropagation();
  }
}

function handleDockPaste(
  event: ReactClipboardEvent<HTMLElement>,
  context: {
    readOnly: boolean;
    addBrowserFile: (file: File) => Promise<void>;
    addLocalPath: (path: string) => Promise<void>;
    sessionID: RefObject<number>;
    isCurrentSession: (session: number) => boolean;
    setError: Dispatch<SetStateAction<string>>;
  },
): void {
  if (context.readOnly) {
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
    void context.addBrowserFile(file);
    return;
  }
  const session = context.sessionID.current;
  void (async () => {
    const path = firstMediaPath(await api.mediaFiles.readClipboardMedia());
    if (path && context.isCurrentSession(session)) await context.addLocalPath(path);
  })().catch((cause) => {
    if (context.isCurrentSession(session)) {
      context.setError(formatConfigurationError(cause));
    }
  });
}

function handleDockDragOver(event: ReactDragEvent<HTMLElement>, readOnly: boolean): void {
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

function handleDockDrop(event: ReactDragEvent<HTMLElement>, readOnly: boolean): void {
  if (hasDraggedFiles(event.dataTransfer)) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (!readOnly) return;
  event.preventDefault();
  event.stopPropagation();
}
