import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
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
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Surface } from "@/components/ui/surface";
import { TooltipHint } from "@/components/ui/tooltip";
import {
  TaskActionErrorNotice,
  TaskActionOutcomeNotice,
  TaskFailureGuidance,
} from "@/components/tasks/TaskFeedback";
import { TextLengthHint } from "@/components/shared/TextLengthHint";
import { CircleAlert, LoaderCircle, RotateCcw, XIcon } from "@/components/ui/icons";
import { usePrefersReducedMotion } from "@/lib/reducedMotion";
import { cn } from "@/lib/utils";
import {
  api,
  type EvaluatedMode,
  type EvaluatedNodeConfig,
  type Node,
  type TaskSummary,
} from "@/api/client";
import {
  useSettingsModal,
  type SettingsModalHandle,
} from "@/components/shared/settingsModalContext";
import {
  claimDesktopFileDrop,
  claimDomFileDrop,
  firstMediaPath,
  isReferenceDropPoint,
} from "@/lib/fileDrop";
import { catalogModeLabel } from "@/lib/catalogLabels";
import { activeMessages, useLocale } from "@/lib/i18n";
import { isImeComposingKeyEvent } from "@/lib/imeComposition";
import { hasDraggedFiles, mediaFileFrom } from "@/lib/mediaAssets";
import {
  TASK_ACTION_LABELS,
  isTerminalTaskStatus,
  taskBatchFailureSummary,
  taskStatusLabel,
  useTaskErrorMessage,
  type TaskAction,
  type TaskActionFailure,
  type TaskActionNotice,
} from "@/lib/taskState";
import {
  hasBlockingOverlay,
  isRedoShortcut,
  isTextEntryTarget,
  isUndoShortcut,
  shouldIsolateOverlayUndo,
} from "@/lib/uiTargets";
import { formatConfigurationError } from "./ConfigurationControls";
import { LinkedReferenceBadge, quotaIcons, quotaLabels } from "./configurationReferences";
import { measureTextWidth, summarizeTextBody } from "./referenceDisplayName";
import type { KeyedReferenceSlot } from "./referenceSlotOrdering";
import type {
  ConfigurationDockLayout,
  ConfigReadiness,
  ReferenceQuotaEntry,
} from "./configFormHelpers";

export interface ConfigurationTaskBarProps {
  task: TaskSummary;
  taskActions: TaskAction[];
  pendingTaskAction: TaskAction | undefined;
  onTaskAction: ((action: TaskAction, taskID: string) => Promise<void> | void) | undefined;
  taskActionError?: TaskActionFailure;
  taskActionNotice?: TaskActionNotice;
  onTaskActionErrorDismiss: (taskID: string) => void;
  onTaskActionNoticeDismiss: (taskID: string) => void;
}

export const ConfigurationTaskBar = memo(function ConfigurationTaskBar({
  task,
  taskActions,
  pendingTaskAction,
  onTaskAction,
  taskActionError,
  taskActionNotice,
  onTaskActionErrorDismiss,
  onTaskActionNoticeDismiss,
}: ConfigurationTaskBarProps): ReactElement {
  useLocale();
  const taskError = useTaskErrorMessage(task);
  const batchFailureSummary = task.requested_count > 1 ? taskBatchFailureSummary(task) : "";
  return (
    <Surface
      variant="elevated"
      radius="sm"
      rim="resting"
      className="configuration-task-bar flex min-h-[34px] min-w-0 flex-col items-stretch gap-1.5 border border-transparent bg-interactive-rest px-2.5 py-1.5 pr-2 data-[task-status=uncertain]:border-status-warning-border data-[task-status=uncertain]:bg-status-warning-soft"
      data-testid="configuration-task-bar"
      data-task-status={task.status}
      aria-live="polite"
    >
      <div className="flex min-h-[22px] min-w-0 items-center gap-[9px]">
        <span className="inline-flex min-w-0 items-center gap-1.5 text-xs leading-[1.3] font-semibold whitespace-nowrap tabular-nums text-ink-primary">
          {task.status === "uncertain" || isTerminalTaskStatus(task.status) ? (
            <CircleAlert
              size={13}
              className={cn(
                "flex-none",
                task.status === "uncertain" ? "text-status-warning" : "text-status-running",
              )}
            />
          ) : (
            <LoaderCircle className="spin flex-none text-status-running" size={13} />
          )}
          <span>{taskStatusLabel(task)}</span>
          {batchFailureSummary ? (
            <span
              className="max-w-[160px] truncate text-[11px] font-normal text-status-warning"
              data-testid="configuration-task-batch-summary"
              title={batchFailureSummary}
            >
              {batchFailureSummary}
            </span>
          ) : null}
          {task.status === "uncertain" && taskError ? (
            <span
              className="max-w-[160px] truncate text-[11px] font-normal text-ink-muted"
              title={taskError}
            >
              {taskError}
            </span>
          ) : null}
        </span>
        {taskActions.length ? (
          <span className="ml-auto flex flex-none items-center gap-[5px]">
            {taskActions.map((action) => {
              const pending = pendingTaskAction === action;
              return (
                <Button
                  key={action}
                  variant="secondary"
                  size="sm"
                  className="h-6! gap-1! bg-interactive-hover! px-2! text-[11px]! text-ink-secondary! shadow-none! hover:bg-interactive-strong! hover:text-ink-primary!"
                  data-testid={`dock-task-action-${action}`}
                  disabled={pendingTaskAction !== undefined || !onTaskAction}
                  onClick={() => {
                    void onTaskAction?.(action, task.id);
                  }}
                >
                  {pending ? <LoaderCircle className="spin" size={11} /> : null}
                  <span>{TASK_ACTION_LABELS[action]}</span>
                </Button>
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
      {!taskActionError && taskActionNotice ? (
        <TaskActionOutcomeNotice
          compact
          taskID={task.id}
          notice={taskActionNotice}
          onDismiss={onTaskActionNoticeDismiss}
        />
      ) : null}
    </Surface>
  );
});

export interface ConfigurationTextReferencesProps {
  slots: KeyedReferenceSlot[];
  sources: Record<string, Node>;
  nameFor?: (sourceNodeID: string) => string | undefined;
  highlightedSlotID?: string | null;
  readOnly: boolean;
  onRemove: (sourceNodeID: string) => void;
}

const TEXT_PILL_NAME_FALLBACK_MAX_WIDTH = 180;

export const ConfigurationTextReferences = memo(function ConfigurationTextReferences({
  slots,
  sources,
  nameFor,
  highlightedSlotID,
  readOnly,
  onRemove,
}: ConfigurationTextReferencesProps): ReactElement | null {
  if (slots.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-[5px]">
      {slots.map(({ slot, id }) => (
        <ConfigurationTextReferencePill
          key={id}
          slot={slot}
          source={sources[slot.source_node_id]}
          liveName={nameFor?.(slot.source_node_id)}
          highlighted={highlightedSlotID === id}
          readOnly={readOnly}
          onRemove={onRemove}
        />
      ))}
    </div>
  );
});

interface ConfigurationTextReferencePillProps {
  slot: KeyedReferenceSlot["slot"];
  source?: Node;
  liveName?: string;
  highlighted?: boolean;
  readOnly: boolean;
  onRemove: (sourceNodeID: string) => void;
}

function ConfigurationTextReferencePill({
  slot,
  source,
  liveName,
  highlighted = false,
  readOnly,
  onRemove,
}: ConfigurationTextReferencePillProps): ReactElement {
  const { messages } = useLocale();
  const label = resolveTextReferenceLabel(source, liveName);
  const bodySummary = summarizeTextBody(source?.text_body, 120);
  const nameRef = useRef<HTMLSpanElement>(null);
  const [nameTruncated, setNameTruncated] = useState(false);

  useEffect(() => {
    const element = nameRef.current;
    if (!element) return;
    const syncTruncation = () => {
      if (element.clientWidth > 0) {
        setNameTruncated(element.scrollWidth > element.clientWidth + 0.5);
      } else {
        setNameTruncated(measureTextWidth(label, element, 12) > TEXT_PILL_NAME_FALLBACK_MAX_WIDTH);
      }
    };
    syncTruncation();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncTruncation);
    observer.observe(element);
    return () => observer.disconnect();
  }, [label]);

  const hasTooltip = nameTruncated || bodySummary !== "";
  const chip = (
    <Chip
      variant="status"
      size="xs"
      tabIndex={hasTooltip ? 0 : undefined}
      data-slot-id={slot.id}
      data-ref-highlighted={highlighted ? "true" : undefined}
      className={cn(
        "configuration-text-pill h-auto max-w-[240px] gap-[5px] py-0.5 pr-[7px] pl-1 text-xs font-normal text-ink-primary transition-colors duration-150 ease-optical",
        highlighted
          ? "border border-focus-ring bg-interactive-strong"
          : "border border-transparent bg-interactive-hover",
      )}
    >
      <b
        className="grid size-4 flex-none place-items-center rounded-full bg-interactive-active font-mono text-[11px] text-ink-secondary"
        aria-hidden="true"
      >
        T
      </b>
      <LinkedReferenceBadge kind={slot.kind} />
      <span ref={nameRef} className="truncate">
        {label}
      </span>
      <button
        className="grid size-[15px] flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-ink-muted hover:bg-interactive-hover hover:text-ink-primary disabled:cursor-not-allowed disabled:opacity-35"
        type="button"
        aria-label={messages.panelDisconnectTextRef()}
        title={messages.panelDisconnectTextRef()}
        disabled={readOnly}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={() => onRemove(slot.source_node_id)}
      >
        <XIcon size={11} />
      </button>
    </Chip>
  );

  if (!hasTooltip) {
    return chip;
  }

  let tooltipBody: ReactNode = bodySummary;
  if (nameTruncated && bodySummary) {
    tooltipBody = (
      <div className="grid gap-0.5">
        <span className="font-medium break-all">{label}</span>
        <span className="text-[11px] text-ink-secondary">{bodySummary}</span>
      </div>
    );
  } else if (nameTruncated) {
    tooltipBody = label;
  }

  return (
    <TooltipHint label={tooltipBody} delay={0}>
      {chip}
    </TooltipHint>
  );
}

function resolveTextReferenceLabel(source?: Node, liveName?: string): string {
  const name = liveName?.trim() || source?.name?.trim() || "";
  if (name) return name;
  return summarizeTextBody(source?.text_body, 24) || activeMessages().panelUnnamedTextNode();
}

export function ConfigurationPromptWell({ children }: { children: ReactNode }): ReactElement {
  return (
    <div
      className="configuration-prompt-well flex flex-col gap-[7px] rounded-lg border border-border-subtle bg-input px-3 py-2.5 transition-[background-color,border-color] duration-150 ease-optical focus-within:border-border-strong focus-within:bg-input-hover"
      data-testid="configuration-prompt-well"
    >
      {children}
    </div>
  );
}

export function ConfigurationScrollBody({ children }: { children: ReactNode }): ReactElement {
  return (
    <div className="configuration-scroll-body flex min-h-0 flex-1 flex-col gap-2.5 overflow-x-hidden overflow-y-auto overscroll-contain py-0.5">
      {children}
    </div>
  );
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
  const { messages: copy } = useLocale();
  const messages = [
    ...new Set([error, saveError ?? ""].map((message) => message.trim()).filter(Boolean)),
  ];
  if (!messages.length) return null;
  return (
    <div
      className="configuration-feedback max-h-[96px] overflow-y-auto overscroll-contain rounded-sm bg-status-failed-soft px-2.5 py-[7px] text-[13px] leading-[1.45] text-status-failed select-text"
      data-testid="configuration-feedback"
      role="alert"
    >
      {messages.map((message, index) => (
        <p key={message} className={cn("m-0 break-words", index > 0 && "mt-[3px]")}>
          {message}
        </p>
      ))}
      {saveError && onRetrySave ? (
        <Button
          variant="secondary"
          size="sm"
          className="configuration-retry-save mt-1.5 mr-1.5 h-6! gap-1! border! border-status-failed-border! bg-status-failed-soft-strong! px-2! text-[11px]! text-status-failed! shadow-none! hover:bg-status-failed-border!"
          data-testid="retry-config-save"
          onClick={onRetrySave}
        >
          <RotateCcw size={12} aria-hidden="true" />
          {copy.panelRetrySave()}
        </Button>
      ) : null}
      {error && onRetryMutation ? (
        <Button
          variant="secondary"
          size="sm"
          className="configuration-retry-save mt-1.5 mr-1.5 h-6! gap-1! border! border-status-failed-border! bg-status-failed-soft-strong! px-2! text-[11px]! text-status-failed! shadow-none! hover:bg-status-failed-border!"
          data-testid="retry-mutation-error"
          onClick={onRetryMutation}
        >
          <RotateCcw size={12} aria-hidden="true" />
          {retryMutationLabel ?? copy.sharedActionRetry()}
        </Button>
      ) : null}
      {error && onDismissError ? (
        <Button
          variant="secondary"
          size="sm"
          className="configuration-retry-save mt-1.5 mr-1.5 h-6! gap-1! border! border-status-failed-border! bg-status-failed-soft-strong! px-2! text-[11px]! text-status-failed! shadow-none! hover:bg-status-failed-border!"
          data-testid="clear-mutation-error"
          onClick={onDismissError}
        >
          <XIcon size={12} aria-hidden="true" />
          {copy.panelClearError()}
        </Button>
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
    <div
      className="configuration-warning flex max-h-[84px] items-start gap-[7px] overflow-y-auto overscroll-contain rounded-sm border border-status-warning-border bg-status-warning-soft px-[9px] py-1.5 text-xs leading-[1.45] text-ink-secondary select-text"
      data-testid="configuration-warning"
      role="status"
    >
      <CircleAlert className="mt-0.5 flex-none text-status-warning" size={12} aria-hidden="true" />
      <div className="grid min-w-0 gap-[3px]">
        {warnings.map((warning) => (
          <p key={warning} className="m-0 break-words">
            {warning}
          </p>
        ))}
      </div>
    </div>
  );
});

export interface ConfigurationModelStatusBannerProps {
  evaluated: EvaluatedNodeConfig | undefined;
  hasSelectedModel: boolean;
  enablingModel: boolean;
  onOpenProviders: () => void;
  onReselectModel: () => void;
  onEnableModel: () => void;
}

export const ConfigurationModelStatusBanner = memo(function ConfigurationModelStatusBanner({
  evaluated,
  hasSelectedModel,
  enablingModel,
  onOpenProviders,
  onReselectModel,
  onEnableModel,
}: ConfigurationModelStatusBannerProps): ReactElement | null {
  const { messages } = useLocale();
  if (!evaluated) return null;
  let variant: "protected" | "disabled" | "unavailable";
  if (evaluated.protected_mode) {
    variant = "protected";
  } else if (evaluated.model_status === "disabled") {
    variant = "disabled";
  } else if (evaluated.model_status === "unavailable" && hasSelectedModel) {
    variant = "unavailable";
  } else {
    return null;
  }
  const warning = variant !== "unavailable";
  let notice: string;
  if (variant === "protected") {
    notice = messages.panelProviderProtectedNotice();
  } else if (variant === "disabled") {
    notice = messages.panelModelDisabledNotice();
  } else {
    notice = messages.panelModelUnavailableNotice();
  }
  let action: { testId: string; label: string; onClick: () => void };
  if (variant === "protected") {
    action = {
      testId: "configuration-open-providers-protected",
      label: messages.panelOpenProviderSettingsAction(),
      onClick: onOpenProviders,
    };
  } else if (variant === "disabled") {
    action = {
      testId: "configuration-enable-model",
      label: messages.panelModelEnableAction(),
      onClick: onEnableModel,
    };
  } else {
    action = {
      testId: "configuration-reselect-model",
      label: messages.panelModelReselectAction(),
      onClick: onReselectModel,
    };
  }
  return (
    <div
      className={cn(
        "configuration-model-status-banner flex min-w-0 items-center gap-[7px] rounded-sm border px-2.5 py-[7px] text-xs leading-[1.45] select-text",
        warning
          ? "border-status-warning-border bg-status-warning-soft text-ink-secondary"
          : "border-status-failed-border bg-status-failed-soft text-status-failed",
      )}
      data-testid="configuration-model-status-banner"
      data-model-status={variant}
      role="status"
    >
      <CircleAlert
        className={cn("flex-none", warning ? "text-status-warning" : "text-status-failed")}
        size={13}
        aria-hidden="true"
      />
      <span className="min-w-0 flex-1">{notice}</span>
      <Button
        className="configuration-model-status-action h-6! flex-none gap-1! bg-interactive-rest! px-2! text-[11px]! text-ink-primary! shadow-none! hover:bg-interactive-hover!"
        data-testid={action.testId}
        disabled={variant === "disabled" && enablingModel}
        size="sm"
        type="button"
        variant="secondary"
        onClick={action.onClick}
      >
        {variant === "disabled" && enablingModel ? (
          <LoaderCircle className="spin" size={11} aria-hidden="true" />
        ) : null}
        <span>{action.label}</span>
      </Button>
    </div>
  );
});

interface ConfigurationQuotaProps {
  entries: ReferenceQuotaEntry[];
  className?: string;
}

const ConfigurationQuota = memo(function ConfigurationQuota({
  entries,
  className,
}: ConfigurationQuotaProps): ReactElement | null {
  const { messages } = useLocale();
  if (!entries.length) return null;
  return (
    <div
      className={cn("configuration-quota flex flex-none items-center gap-[9px]", className)}
      aria-label={messages.panelReferenceQuotaAriaLabel()}
      data-testid="configuration-quota"
    >
      {entries.map((entry) => {
        const Icon = quotaIcons[entry.kind];
        const exceeded = entry.used > entry.maximum;
        return (
          <span
            key={entry.kind}
            className={cn(
              "quota-chip inline-flex items-center gap-1 font-mono text-[11px] font-medium tabular-nums",
              exceeded ? "is-exceeded text-status-failed" : "text-ink-secondary",
            )}
            data-testid={`quota-chip-${entry.kind}`}
            data-exceeded={exceeded ? "true" : undefined}
            title={
              exceeded
                ? messages.panelQuotaExceededTitle(
                    quotaLabels[entry.kind],
                    entry.used,
                    entry.maximum,
                  )
                : undefined
            }
            aria-label={messages.panelQuotaAriaLabel(
              quotaLabels[entry.kind],
              entry.used,
              entry.maximum,
            )}
          >
            <Icon
              size={12}
              strokeWidth={1.5}
              aria-hidden="true"
              className={exceeded ? "opacity-100" : "opacity-90"}
            />
            <span>
              {entry.used}/{entry.maximum}
            </span>
          </span>
        );
      })}
    </div>
  );
});

export function inlineConfigurationQuota(
  modes: readonly EvaluatedMode[] | undefined,
  quotaEntries: ReferenceQuotaEntry[],
): ReactNode {
  if ((modes?.length ?? 0) > 1 || !quotaEntries.length) return null;
  return <ConfigurationQuota entries={quotaEntries} />;
}

export interface ConfigurationModeRowProps {
  modes: readonly EvaluatedMode[] | undefined;
  inputMode: string | undefined;
  hasConfig: boolean;
  readOnly: boolean;
  readiness: ConfigReadiness;
  changeInputMode: (nextModeID: string) => void;
  quotaEntries: ReferenceQuotaEntry[];
}

export const ConfigurationModeRow = memo(function ConfigurationModeRow({
  modes: evaluatedModes,
  inputMode,
  hasConfig,
  readOnly,
  readiness,
  changeInputMode,
  quotaEntries,
}: ConfigurationModeRowProps): ReactElement | null {
  const { messages } = useLocale();
  const modes = evaluatedModes ?? [];
  if (modes.length <= 1) return null;
  return (
    <div
      className="configuration-mode-row flex min-h-[28px] min-w-0 shrink-0 items-center justify-between gap-2.5"
      data-generate-state={readiness.state}
    >
      <div
        className="configuration-mode-tabs flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
        role="group"
        aria-label={messages.panelInputModeAriaLabel()}
        data-testid="configuration-mode-tabs"
      >
        {modes.map((value) => {
          const active = value.id === inputMode;
          return (
            <button
              key={value.id}
              type="button"
              aria-pressed={active}
              disabled={readOnly}
              className={cn(
                "h-[25px] shrink-0 cursor-pointer rounded-pill border-0 px-2.5 text-xs whitespace-nowrap transition-colors duration-150 ease-optical disabled:cursor-not-allowed disabled:opacity-45",
                active
                  ? "is-active bg-interactive-active font-semibold text-ink-primary disabled:bg-interactive-rest disabled:text-ink-secondary"
                  : "bg-transparent font-medium text-ink-secondary hover:bg-interactive-rest hover:text-ink-primary disabled:bg-transparent disabled:text-ink-muted",
              )}
              onClick={() => {
                if (!hasConfig || readOnly) return;
                changeInputMode(value.id);
              }}
            >
              {catalogModeLabel(value.id)}
            </button>
          );
        })}
      </div>
      <ConfigurationQuota entries={quotaEntries} className="ml-auto" />
    </div>
  );
});

export interface ConfigurationTaskFeedbackProps {
  activeTask: TaskSummary | undefined;
  latestTask?: TaskSummary | null;
  currentAssetID?: string;
  failureTask: TaskSummary | null;
  taskActions: TaskAction[];
  pendingTaskAction: TaskAction | undefined;
  onTaskAction: ((action: TaskAction, taskID: string) => Promise<void> | void) | undefined;
  taskActionError: TaskActionFailure | undefined;
  taskActionErrorTask: TaskSummary | undefined;
  taskActionNotice: TaskActionNotice | undefined;
  onTaskActionErrorDismiss: (taskID: string) => void;
  onTaskActionNoticeDismiss: (taskID: string) => void;
  onOpenProviders: () => void;
}

const EMPTY_ACTIONS: TaskAction[] = [];

export const ConfigurationTaskFeedback = memo(function ConfigurationTaskFeedback({
  activeTask,
  latestTask,
  currentAssetID,
  failureTask,
  taskActions,
  pendingTaskAction,
  onTaskAction,
  taskActionError,
  taskActionErrorTask,
  taskActionNotice,
  onTaskActionErrorDismiss,
  onTaskActionNoticeDismiss,
  onOpenProviders,
}: ConfigurationTaskFeedbackProps): ReactElement | null {
  useLocale();
  const task = taskActionErrorTask ?? activeTask;
  const noticeTaskID = latestTask?.id;
  const latestTaskMatchesCurrent =
    !latestTask?.output_asset_id ||
    currentAssetID === undefined ||
    currentAssetID === latestTask.output_asset_id;
  const lengthHint =
    latestTask?.status === "succeeded" &&
    latestTask.finish_reason === "length" &&
    latestTaskMatchesCurrent ? (
      <TextLengthHint finishReason={latestTask.finish_reason} />
    ) : null;
  const partialSummaryError = useTaskErrorMessage(
    latestTask?.status === "partial_succeeded" ? latestTask : null,
  );
  const partialSummary =
    !task && latestTask?.status === "partial_succeeded" ? (
      <Surface
        variant="elevated"
        radius="sm"
        rim="resting"
        className="configuration-task-bar flex min-h-[34px] min-w-0 items-center gap-2 border border-status-warning-border bg-status-warning-soft px-2.5 py-1.5 text-xs leading-[1.35] tabular-nums"
        data-testid="configuration-task-partial-summary"
        data-task-status={latestTask.status}
        aria-live="polite"
      >
        <CircleAlert size={13} className="flex-none text-status-warning" aria-hidden="true" />
        <span className="flex-none font-semibold text-status-warning">
          {taskStatusLabel(latestTask)}
        </span>
        {(() => {
          const detail = [
            latestTask.requested_count > 1 ? taskBatchFailureSummary(latestTask) : "",
            partialSummaryError,
          ]
            .filter(Boolean)
            .join(" · ");
          return detail ? (
            <span className="min-w-0 truncate text-[11px] text-ink-secondary" title={detail}>
              {detail}
            </span>
          ) : null;
        })()}
      </Surface>
    ) : null;
  if (task) {
    const matchingNotice = noticeTaskID === task.id ? taskActionNotice : undefined;
    return (
      <>
        <ConfigurationTaskBar
          task={task}
          taskActions={task === activeTask ? taskActions : EMPTY_ACTIONS}
          pendingTaskAction={pendingTaskAction}
          onTaskAction={onTaskAction}
          taskActionError={taskActionError}
          taskActionNotice={matchingNotice}
          onTaskActionErrorDismiss={onTaskActionErrorDismiss}
          onTaskActionNoticeDismiss={onTaskActionNoticeDismiss}
        />
        {taskActionNotice && noticeTaskID && noticeTaskID !== task.id ? (
          <TaskActionOutcomeNotice
            taskID={noticeTaskID}
            notice={taskActionNotice}
            onDismiss={onTaskActionNoticeDismiss}
          />
        ) : null}
        {lengthHint}
      </>
    );
  }
  const standaloneNotice =
    taskActionNotice && noticeTaskID ? (
      <TaskActionOutcomeNotice
        taskID={noticeTaskID}
        notice={taskActionNotice}
        onDismiss={onTaskActionNoticeDismiss}
      />
    ) : null;
  if (!failureTask && !standaloneNotice && !partialSummary) return lengthHint;
  return (
    <>
      {standaloneNotice}
      {partialSummary}
      {failureTask ? (
        <TaskFailureGuidance compact task={failureTask} onOpenProviders={onOpenProviders} />
      ) : null}
      {lengthHint}
    </>
  );
});

export interface ConfigurationNoticeProps {
  noticeText: string;
  onClose: () => void;
}

export function ConfigurationNotice({
  noticeText,
  onClose,
}: ConfigurationNoticeProps): ReactElement | null {
  const { messages } = useLocale();
  if (!noticeText) return null;
  return (
    <div
      className="flex items-start gap-2 rounded-sm bg-interactive-rest px-2.5 py-[7px] text-[13px] leading-[1.45] text-ink-secondary select-text"
      role="status"
      data-testid="configuration-notice"
    >
      <span className="min-w-0 flex-1">{noticeText}</span>
      <button
        className="grid size-4 flex-none cursor-pointer place-items-center rounded-xs border-0 bg-transparent p-0 text-ink-muted hover:bg-interactive-hover hover:text-ink-primary"
        type="button"
        data-testid="configuration-notice-close"
        aria-label={messages.panelDismissNoticeAriaLabel()}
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
  onRedo?: () => Promise<void>;
  addBrowserFile: (file: File) => Promise<void>;
  addLocalPath: (path: string) => Promise<void>;
  addLocalPathRef: RefObject<(path: string) => Promise<void>>;
  setError: Dispatch<SetStateAction<string>>;
  children: (helpers: { onOpenProviders: () => void }) => ReactNode;
}

export function useDrawerTransition(
  nodeID: string,
  bottom: number,
  drawerBottom: number | undefined,
): boolean {
  const [drawerTransition, setDrawerTransition] = useState(false);
  const previousAnchorBounds = useRef({ bottom, drawerBottom });
  const drawerTransitionTimer = useRef<number | undefined>(undefined);

  useLayoutEffect(() => {
    window.clearTimeout(drawerTransitionTimer.current);
    previousAnchorBounds.current = { bottom, drawerBottom };
    setDrawerTransition(false);
  }, [nodeID]);

  useLayoutEffect(() => {
    const previous = previousAnchorBounds.current;
    previousAnchorBounds.current = { bottom, drawerBottom };
    const sameBottom = Math.abs(previous.bottom - bottom) < 0.5;
    const presenceChanged = (previous.drawerBottom !== undefined) !== (drawerBottom !== undefined);
    const heightChanged =
      sameBottom && Math.abs((previous.drawerBottom ?? 0) - (drawerBottom ?? 0)) >= 0.5;
    if (presenceChanged || heightChanged) {
      window.clearTimeout(drawerTransitionTimer.current);
      setDrawerTransition(true);
      drawerTransitionTimer.current = window.setTimeout(() => setDrawerTransition(false), 340);
    } else if (!sameBottom) {
      window.clearTimeout(drawerTransitionTimer.current);
      setDrawerTransition(false);
    }
  }, [bottom, drawerBottom]);

  useEffect(() => () => window.clearTimeout(drawerTransitionTimer.current), []);
  return drawerTransition;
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
  onRedo,
  addBrowserFile,
  addLocalPath,
  addLocalPathRef,
  setError,
  children,
}: ConfigurationDockShellProps): ReactElement {
  const { messages } = useLocale();
  const settingsModal = useSettingsModal();
  const reducedMotion = usePrefersReducedMotion();
  const previousTopRef = useRef<number | null>(null);
  const previousNodeIDRef = useRef(nodeID);
  const activeAnimationRef = useRef<Animation | null>(null);

  useEffect(() => {
    return () => {
      activeAnimationRef.current?.cancel();
      activeAnimationRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    const element = dock.current;
    if (!element) return;
    if (previousNodeIDRef.current !== nodeID) {
      activeAnimationRef.current?.cancel();
      activeAnimationRef.current = null;
      previousNodeIDRef.current = nodeID;
      previousTopRef.current = null;
      return;
    }
    if (!drawerTransition) {
      activeAnimationRef.current?.cancel();
      activeAnimationRef.current = null;
      return;
    }
    const running = activeAnimationRef.current;
    const currentVisualTop = running ? element.getBoundingClientRect().top : null;
    if (running) {
      running.cancel();
      activeAnimationRef.current = null;
    }
    const nextTop = element.getBoundingClientRect().top;
    const startTop = currentVisualTop ?? previousTopRef.current;
    previousTopRef.current = nextTop;
    if (reducedMotion || startTop === null || typeof element.animate !== "function") {
      return;
    }
    const deltaY = startTop - nextTop;
    if (Math.abs(deltaY) < 1) return;
    const animation = element.animate(
      [
        { transform: `translate3d(-50%, ${deltaY}px, 0)` },
        { transform: "translate3d(-50%, 0, 0)" },
      ],
      { duration: 200, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    );
    activeAnimationRef.current = animation;
    const clearAnimation = () => {
      if (activeAnimationRef.current === animation) {
        activeAnimationRef.current = null;
      }
    };
    animation.onfinish = clearAnimation;
    animation.oncancel = clearAnimation;
  }, [dock, drawerTransition, layout.bottom, layout.top, nodeID, reducedMotion]);

  useEffect(() => {
    if (drawerTransition) return;
    const frame = requestAnimationFrame(() => {
      const element = dock.current;
      if (element) {
        previousTopRef.current = element.getBoundingClientRect().top;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [dock, drawerTransition, layout.bottom, layout.top, nodeID]);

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
    settingsModal.openSettings({ section: "providers", onClose: restoreDockFocus });
  };

  return (
    <Surface
      as="aside"
      ref={dock}
      variant="popover"
      rim="none"
      radius="2xl"
      className="node-configuration nodrag nowheel fixed z-70 flex flex-col gap-2.5 overflow-x-hidden overflow-y-auto overscroll-contain scroll-py-3.5 border border-rim-resting bg-glass-panel! px-4 py-3.5 outline-none data-[suspended=true]:pointer-events-none data-[suspended=true]:invisible max-[760px]:px-3 max-[760px]:py-3"
      role="dialog"
      aria-label={messages.panelRegionAriaLabel()}
      aria-hidden={suspended}
      inert={suspended}
      data-testid="node-configuration-dock"
      data-node-id={nodeID}
      data-config-dirty={isDirty}
      data-config-saving={isSaving}
      data-config-failed={hasFailure}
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
          onUndo,
          onRedo,
          pickerOpen,
          setPickerOpen,
          modelPopoverOpen,
          setModelPopoverOpen,
          settingsModal,
          closeCanvasLayerRef,
          sessionID,
          isCurrentSession,
          setError,
        })
      }
    >
      {children({ onOpenProviders })}
    </Surface>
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
        "--configuration-left-inset": `${layout.leftInset}px`,
      }
    : { left: layout.left, width: layout.width };
  return { ...horizontal, top: layout.top, bottom: layout.bottom, maxHeight: layout.maxHeight };
}

function handleDockKeyDown(
  event: ReactKeyboardEvent<HTMLElement>,
  context: {
    dock: RefObject<HTMLElement | null>;
    suspended: boolean;
    onUndo?: () => Promise<void>;
    onRedo?: () => Promise<void>;
    pickerOpen: boolean;
    setPickerOpen: Dispatch<SetStateAction<boolean>>;
    modelPopoverOpen: boolean;
    setModelPopoverOpen: Dispatch<SetStateAction<boolean>>;
    settingsModal: SettingsModalHandle;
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
  const keyEvent = event.nativeEvent;
  const undo = isUndoShortcut(keyEvent);
  const redo = isRedoShortcut(keyEvent);
  if (undo || redo) {
    if (event.defaultPrevented || isImeComposingKeyEvent(keyEvent)) return;
    if (textEntry) return;
    event.preventDefault();
    event.stopPropagation();
    const action = undo ? context.onUndo : context.onRedo;
    if (action) {
      const session = context.sessionID.current;
      void action().catch((cause) => {
        if (context.isCurrentSession(session)) {
          context.setError(formatConfigurationError(cause));
        }
      });
    }
    return;
  }
  if (event.key === "Escape") {
    if (
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      event.nativeEvent.keyCode === 229
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    if (context.pickerOpen) context.setPickerOpen(false);
    else if (context.modelPopoverOpen) context.setModelPopoverOpen(false);
    else if (context.settingsModal.isOpen) context.settingsModal.closeSettings();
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
