import { memo, useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Surface } from "@/components/ui/surface";
import { TooltipHint } from "@/components/ui/tooltip";
import { MemberStatusStrip, TaskMemberBreakdown } from "@/components/tasks/TaskMemberBreakdown";
import {
  TaskActionErrorNotice,
  TaskActionOutcomeNotice,
  TaskFailureGuidance,
} from "@/components/tasks/TaskFeedback";
import { TextLengthHint } from "@/components/shared/TextLengthHint";
import { CircleAlert, LoaderCircle, RotateCcw, XIcon } from "@/components/ui/icons";
import { cn } from "@/lib/utils";
import type { EvaluatedMode, EvaluatedNodeConfig, Node } from "@/api/client";
import { catalogModeLabel } from "@/lib/catalogLabels";
import { activeMessages, useLocale } from "@/lib/i18n";
import {
  TASK_ACTION_LABELS,
  hasPendingMemberAction,
  isTerminalTaskStatus,
  taskBatchFailureSummary,
  taskStatusLabel,
  useTaskErrorMessage,
  type TaskAction,
  type TaskActionController,
  type TaskActionFailure,
  type TaskActionNotice,
  type TaskUnit,
  type TaskUnitAction,
} from "@/lib/taskState";
import { LinkedReferenceBadge, quotaIcons, quotaLabels } from "./configurationReferences";
import { measureTextWidth, summarizeTextBody } from "./referenceDisplayName";
import type { KeyedReferenceSlot } from "./referenceSlotOrdering";
import type { ConfigReadiness, ReferenceQuotaEntry } from "./configFormHelpers";

type ConfigurationTaskBarTone = "active" | "partial" | "failed";

export interface ConfigurationTaskBarProps {
  task: TaskUnit;
  taskActions: TaskAction[];
  pendingTaskAction: TaskAction | undefined;
  tone?: ConfigurationTaskBarTone;
  taskControl?: TaskActionController;
  onTaskAction: ((action: TaskUnitAction, unit: TaskUnit) => Promise<void> | void) | undefined;
  taskActionError?: TaskActionFailure;
  taskActionNotice?: TaskActionNotice;
  onTaskActionErrorDismiss: (unitKey: string) => void;
  onTaskActionNoticeDismiss: (unitKey: string) => void;
}

const TASK_BAR_TONE_CONFIG: Record<
  ConfigurationTaskBarTone,
  { testID: string; surfaceClass: string; titleClass: string }
> = {
  active: {
    testID: "configuration-task-bar",
    surfaceClass:
      "border-transparent bg-interactive-rest data-[task-status=uncertain]:border-status-warning-border data-[task-status=uncertain]:bg-status-warning-soft",
    titleClass: "text-ink-primary",
  },
  partial: {
    testID: "configuration-task-partial-summary",
    surfaceClass: "border-status-warning-border bg-status-warning-soft",
    titleClass: "text-status-warning",
  },
  failed: {
    testID: "configuration-task-failed-summary",
    surfaceClass: "border-status-failed-border/70 bg-status-failed-soft/50",
    titleClass: "text-status-failed",
  },
};

function renderTaskBarIcon(task: TaskUnit, tone: ConfigurationTaskBarTone): ReactElement {
  if (tone === "partial") {
    return <CircleAlert size={13} className="flex-none text-status-warning" aria-hidden="true" />;
  }
  if (tone === "failed") {
    return <CircleAlert size={13} className="flex-none text-status-failed" aria-hidden="true" />;
  }
  if (task.status === "uncertain" || isTerminalTaskStatus(task.status)) {
    return (
      <CircleAlert
        size={13}
        className={cn(
          "flex-none",
          task.status === "uncertain" ? "text-status-warning" : "text-status-running",
        )}
      />
    );
  }
  return <LoaderCircle className="spin flex-none text-status-running" size={13} />;
}

export const ConfigurationTaskBar = memo(function ConfigurationTaskBar({
  task,
  taskActions,
  pendingTaskAction,
  tone = "active",
  taskControl,
  onTaskAction,
  taskActionError,
  taskActionNotice,
  onTaskActionErrorDismiss,
  onTaskActionNoticeDismiss,
}: ConfigurationTaskBarProps): ReactElement {
  useLocale();
  const taskError = useTaskErrorMessage(task);
  const batchFailureSummary = task.requested_count > 1 ? taskBatchFailureSummary(task) : "";
  const summaryDetail =
    tone === "partial"
      ? [batchFailureSummary, taskError].filter(Boolean).join(" · ")
      : batchFailureSummary;
  const toneConfig = TASK_BAR_TONE_CONFIG[tone];
  const showCandidateStrip = task.requested_count > 1 && task.members.length > 0;
  const showCandidateBreakdown = showCandidateStrip && Boolean(taskControl);
  const effectivePendingAction = taskControl?.pendingUnitActions[task.key] ?? pendingTaskAction;
  const candidateBusy = taskControl
    ? hasPendingMemberAction(task, taskControl.pendingMemberActions)
    : false;
  const effectiveError = taskControl?.unitActionErrors[task.key] ?? taskActionError;
  const effectiveNotice = taskControl?.unitActionNotices[task.key] ?? taskActionNotice;
  const canDispatch = Boolean(taskControl || onTaskAction);
  const dispatchTaskAction = (action: TaskUnitAction, unit: TaskUnit) => {
    if (taskControl) {
      taskControl.onUnitAction(action, unit);
      return;
    }
    void onTaskAction?.(action, unit);
  };
  const dismissError = taskControl?.onDismissUnitFeedback ?? onTaskActionErrorDismiss;
  const dismissNotice = taskControl?.onDismissUnitFeedback ?? onTaskActionNoticeDismiss;
  const headerAndFeedback = (
    <>
      <div className="flex min-h-[22px] min-w-0 items-center gap-[9px]">
        <span
          className={cn(
            "inline-flex min-w-0 items-center gap-1.5 text-xs leading-[1.3] font-semibold whitespace-nowrap tabular-nums",
            toneConfig.titleClass,
          )}
        >
          {renderTaskBarIcon(task, tone)}
          <span>{taskStatusLabel(task)}</span>
          {tone === "active" && batchFailureSummary ? (
            <span
              className="max-w-[160px] truncate text-[11px] font-normal text-status-warning"
              data-testid="configuration-task-batch-summary"
              title={batchFailureSummary}
            >
              {batchFailureSummary}
            </span>
          ) : null}
          {tone !== "active" && summaryDetail ? (
            <span
              className="min-w-0 truncate text-[11px] font-normal text-ink-secondary"
              data-testid="configuration-task-batch-summary"
              title={summaryDetail}
            >
              {summaryDetail}
            </span>
          ) : null}
          {tone === "active" && task.status === "uncertain" && taskError ? (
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
              const pending = effectivePendingAction === action;
              return (
                <Button
                  key={action}
                  variant="secondary"
                  size="sm"
                  className="h-6! gap-1! bg-interactive-hover! px-2! text-[11px]! text-ink-secondary! shadow-none! hover:bg-interactive-strong! hover:text-ink-primary!"
                  data-testid={`dock-task-action-${action}`}
                  disabled={effectivePendingAction !== undefined || candidateBusy || !canDispatch}
                  onClick={() => dispatchTaskAction(action, task)}
                >
                  {pending ? <LoaderCircle className="spin" size={11} /> : null}
                  <span>{TASK_ACTION_LABELS[action]}</span>
                </Button>
              );
            })}
          </span>
        ) : null}
      </div>
      {showCandidateStrip ? (
        <MemberStatusStrip
          members={task.members}
          testID={`configuration-task-candidate-strip-${task.id}`}
        />
      ) : null}
      {effectiveError ? (
        <TaskActionErrorNotice
          compact
          unit={task}
          failure={effectiveError}
          pendingAction={effectivePendingAction}
          onRetry={dispatchTaskAction}
          onDismiss={dismissError}
        />
      ) : null}
      {!effectiveError && effectiveNotice ? (
        <TaskActionOutcomeNotice
          compact
          unitID={task.id}
          unitKey={task.key}
          notice={effectiveNotice}
          onDismiss={dismissNotice}
        />
      ) : null}
    </>
  );
  return (
    <Surface
      variant="elevated"
      radius="sm"
      rim="resting"
      className={cn(
        "configuration-task-bar flex min-h-[34px] min-w-0 shrink-0 flex-col items-stretch overflow-hidden border",
        toneConfig.surfaceClass,
        showCandidateBreakdown ? "gap-1 px-0.5 pt-1.5 pb-0" : "gap-1.5 px-2.5 py-1.5 pr-2",
      )}
      data-testid={toneConfig.testID}
      data-task-status={task.status}
      aria-live="polite"
    >
      {showCandidateBreakdown && taskControl ? (
        <>
          <div className="flex min-w-0 flex-col gap-1.5 px-2">{headerAndFeedback}</div>
          <TaskMemberBreakdown unit={task} taskControl={taskControl} compact />
        </>
      ) : (
        headerAndFeedback
      )}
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
  activeTask: TaskUnit | undefined;
  latestTask?: TaskUnit | null;
  currentAssetID?: string;
  failureTask: TaskUnit | null;
  taskActions: TaskAction[];
  pendingTaskAction: TaskAction | undefined;
  taskControl?: TaskActionController;
  onTaskAction: ((action: TaskUnitAction, unit: TaskUnit) => Promise<void> | void) | undefined;
  taskActionError: TaskActionFailure | undefined;
  taskActionErrorTask: TaskUnit | undefined;
  taskActionNotice: TaskActionNotice | undefined;
  onTaskActionErrorDismiss: (unitKey: string) => void;
  onTaskActionNoticeDismiss: (unitKey: string) => void;
  onOpenProviders: () => void;
}

const EMPTY_ACTIONS: TaskAction[] = [];

function retryActionsFor(unit: TaskUnit): TaskAction[] {
  if (unit.allowed_actions.includes("retry_failed")) return ["retry_failed"];
  if (unit.allowed_actions.includes("retry")) return ["retry"];
  return EMPTY_ACTIONS;
}

// 多输出全失败时固定顶区仅保留紧凑汇总条，失败指引随表单滚动，避免矮视口把提示词编辑区挤出首屏
export function inlineFailureGuidanceTask(
  activeTask: TaskUnit | undefined,
  latestTask: TaskUnit | null | undefined,
  failureTask: TaskUnit | null,
): TaskUnit | null {
  if (activeTask || latestTask?.status === "partial_succeeded") return null;
  if (!failureTask || failureTask.requested_count <= 1) return null;
  return failureTask;
}

export const ConfigurationTaskFeedback = memo(function ConfigurationTaskFeedback({
  activeTask,
  latestTask,
  currentAssetID,
  failureTask,
  taskActions,
  pendingTaskAction,
  taskControl,
  onTaskAction,
  taskActionError,
  taskActionErrorTask,
  taskActionNotice,
  onTaskActionErrorDismiss,
  onTaskActionNoticeDismiss,
  onOpenProviders,
}: ConfigurationTaskFeedbackProps): ReactElement | null {
  useLocale();
  const isPartialLatest = !activeTask && latestTask?.status === "partial_succeeded";
  const inlineFailureTask = inlineFailureGuidanceTask(activeTask, latestTask, failureTask);
  const isStandaloneFailure =
    !activeTask && !isPartialLatest && !inlineFailureTask && Boolean(failureTask);
  const hasUnmatchedErrorTask =
    taskActionErrorTask !== undefined &&
    taskActionErrorTask.key !== activeTask?.key &&
    !(isPartialLatest && taskActionErrorTask.key === latestTask.key) &&
    !(inlineFailureTask && taskActionErrorTask.key === inlineFailureTask.key) &&
    !(isStandaloneFailure && failureTask && taskActionErrorTask.key === failureTask.key);
  const noticeUnit = activeTask ?? latestTask;
  const noticeUnitKey = noticeUnit?.key;
  const noticeForTask = noticeUnitKey
    ? (taskControl?.unitActionNotices[noticeUnitKey] ?? taskActionNotice)
    : undefined;
  const dismissNotice = taskControl?.onDismissUnitFeedback ?? onTaskActionNoticeDismiss;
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

  let primaryTask: TaskUnit | undefined;
  let tone: ConfigurationTaskBarTone = "active";
  let barActions: TaskAction[] = EMPTY_ACTIONS;
  if (hasUnmatchedErrorTask) {
    primaryTask = taskActionErrorTask;
  } else if (activeTask) {
    primaryTask = activeTask;
    barActions = taskActions;
  } else if (isPartialLatest) {
    primaryTask = latestTask;
    tone = "partial";
    barActions = retryActionsFor(latestTask);
  } else if (inlineFailureTask) {
    primaryTask = inlineFailureTask;
    tone = "failed";
    barActions = retryActionsFor(inlineFailureTask);
  } else if (isStandaloneFailure && failureTask) {
    primaryTask = failureTask;
    tone = "failed";
    barActions = retryActionsFor(failureTask);
  }

  if (primaryTask) {
    const matchingNotice = noticeUnitKey === primaryTask.key ? taskActionNotice : undefined;
    const matchingError =
      taskActionErrorTask?.key === primaryTask.key ? taskActionError : undefined;
    const showStandaloneNotice =
      noticeForTask !== undefined && noticeUnit && noticeUnitKey !== primaryTask.key;
    return (
      <>
        <ConfigurationTaskBar
          key={primaryTask.key}
          task={primaryTask}
          taskActions={barActions}
          pendingTaskAction={pendingTaskAction}
          tone={tone}
          taskControl={taskControl}
          onTaskAction={onTaskAction}
          taskActionError={matchingError}
          taskActionNotice={matchingNotice}
          onTaskActionErrorDismiss={onTaskActionErrorDismiss}
          onTaskActionNoticeDismiss={onTaskActionNoticeDismiss}
        />
        {isStandaloneFailure && failureTask ? (
          <TaskFailureGuidance compact unit={failureTask} onOpenProviders={onOpenProviders} />
        ) : null}
        {showStandaloneNotice ? (
          <TaskActionOutcomeNotice
            unitID={noticeUnit.id}
            unitKey={noticeUnit.key}
            notice={noticeForTask}
            onDismiss={dismissNotice}
          />
        ) : null}
        {lengthHint}
      </>
    );
  }
  const standaloneNotice =
    noticeForTask && noticeUnit ? (
      <TaskActionOutcomeNotice
        unitID={noticeUnit.id}
        unitKey={noticeUnit.key}
        notice={noticeForTask}
        onDismiss={dismissNotice}
      />
    ) : null;
  if (!failureTask && !standaloneNotice) return lengthHint;
  return (
    <>
      {standaloneNotice}
      {failureTask && !inlineFailureTask ? (
        <TaskFailureGuidance compact unit={failureTask} onOpenProviders={onOpenProviders} />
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
