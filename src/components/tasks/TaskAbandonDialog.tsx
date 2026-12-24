import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { CircleAlert, LoaderCircle, RefreshCw } from "@/components/ui/icons";
import {
  candidateStatusLabel,
  isTerminalTaskStatus,
  nodeKindTaskTitle,
  taskStatusLabel,
  useTaskErrorMessage,
  type TaskAction,
} from "@/lib/taskState";
import { activeMessages, useLocale } from "@/lib/i18n";
import type { CandidateSummary, TaskSummary } from "@/api/client";

export interface TaskActionResult {
  task?: TaskSummary;
  error?: string;
}

export type AbandonTarget =
  | { kind: "task"; taskID: string }
  | { kind: "candidate"; taskID: string; candidateIndex: number };

export interface TaskAbandonDialogProps {
  open: boolean;
  target: AbandonTarget | null;
  task: TaskSummary | null;
  pendingAction?: TaskAction;
  onClose: () => void;
  onRefresh: (target: AbandonTarget) => Promise<TaskActionResult>;
  onConfirm: (target: AbandonTarget) => Promise<TaskActionResult>;
}

interface TaskAbandonActionsProps {
  busy: boolean;
  canQuery: boolean;
  canAbandon: boolean;
  refreshing: boolean;
  abandoning: boolean;
  pendingAction: TaskAction | undefined;
  onClose: () => void;
  onQuery: () => void;
  onAbandon: () => void;
}

function TaskAbandonActions({
  busy,
  canQuery,
  canAbandon,
  refreshing,
  abandoning,
  pendingAction,
  onClose,
  onQuery,
  onAbandon,
}: TaskAbandonActionsProps): React.JSX.Element {
  const { messages } = useLocale();
  return (
    <footer className="mt-[18px] flex flex-wrap justify-end gap-1.5">
      <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>
        {messages.sharedActionBack()}
      </Button>
      {canQuery ? (
        <Button
          variant="secondary"
          size="sm"
          data-testid="task-abandon-refresh"
          disabled={busy}
          aria-busy={refreshing || pendingAction === "refresh"}
          onClick={onQuery}
        >
          {refreshing || pendingAction === "refresh" ? (
            <LoaderCircle className="spin" size={12} aria-hidden="true" />
          ) : (
            <RefreshCw size={12} aria-hidden="true" />
          )}
          {messages.tasksAbandonRefreshButton()}
        </Button>
      ) : null}
      <Button
        variant="warning"
        size="sm"
        data-testid="task-abandon-confirm"
        disabled={busy || !canAbandon}
        aria-busy={abandoning || pendingAction === "abandon"}
        onClick={onAbandon}
      >
        {abandoning || pendingAction === "abandon" ? (
          <LoaderCircle className="spin" size={12} aria-hidden="true" />
        ) : null}
        {messages.tasksAbandonConfirmButton()}
      </Button>
    </footer>
  );
}

interface TaskAbandonStatusProps {
  statusLabel: string;
  errorSource: Pick<TaskSummary, "error_code" | "error_params">;
  hasQueried: boolean;
  queryError: string;
  actionError: string;
}

function TaskAbandonStatus({
  statusLabel,
  errorSource,
  hasQueried,
  queryError,
  actionError,
}: TaskAbandonStatusProps): React.JSX.Element {
  const { messages } = useLocale();
  const errorMessage = useTaskErrorMessage(errorSource);
  return (
    <>
      <div
        className="mt-3 flex min-h-7 items-center gap-2 text-[11px] text-ink-muted"
        data-testid="task-abandon-status"
      >
        <span>{messages.tasksAbandonLatestStatusLabel()}</span>
        <strong className="text-[11px] font-semibold text-ink-primary">{statusLabel}</strong>
        {hasQueried ? <span>{messages.tasksAbandonRefreshedBadge()}</span> : null}
      </div>
      {errorMessage ? (
        <p
          className="mt-2 mb-0 text-[11px] leading-normal text-status-failed [overflow-wrap:anywhere]"
          role="alert"
        >
          {errorMessage}
        </p>
      ) : null}
      {queryError ? (
        <p
          className="mt-2 mb-0 rounded-sm bg-status-failed-soft px-2 py-[7px] text-[11px] leading-normal text-status-failed [overflow-wrap:anywhere]"
          data-testid="task-abandon-query-error"
          role="alert"
        >
          {queryError}
        </p>
      ) : null}
      {actionError ? (
        <p
          className="mt-2 mb-0 rounded-sm bg-status-failed-soft px-2 py-[7px] text-[11px] leading-normal text-status-failed [overflow-wrap:anywhere]"
          data-testid="task-abandon-action-error"
          role="alert"
        >
          {actionError}
        </p>
      ) : null}
    </>
  );
}

function findAbandonCandidate(
  task: TaskSummary | null,
  target: AbandonTarget | null,
): CandidateSummary | null {
  if (!task || !target || target.kind !== "candidate") return null;
  return task.candidates.find((item) => item.candidate_index === target.candidateIndex) ?? null;
}

export function TaskAbandonDialog({
  open,
  target,
  task,
  pendingAction,
  onClose,
  onRefresh,
  onConfirm,
}: TaskAbandonDialogProps): React.JSX.Element | null {
  const { messages } = useLocale();
  const [refreshing, setRefreshing] = useState(false);
  const [abandoning, setAbandoning] = useState(false);
  const [queryError, setQueryError] = useState("");
  const [actionError, setActionError] = useState("");
  const [hasQueried, setHasQueried] = useState(false);
  const terminalCloseHandled = useRef(false);
  const sessionSeqRef = useRef(0);

  const candidateIndex = target?.kind === "candidate" ? target.candidateIndex : -1;
  const activeCandidate = findAbandonCandidate(task, target);
  const targetStatus = target?.kind === "candidate" ? activeCandidate?.status : task?.status;

  useEffect(() => {
    sessionSeqRef.current += 1;
    setRefreshing(false);
    setAbandoning(false);
    setQueryError("");
    setActionError("");
    setHasQueried(false);
    terminalCloseHandled.current = false;
    return () => {
      sessionSeqRef.current += 1;
    };
  }, [open, target?.kind, target?.taskID, candidateIndex]);

  useEffect(() => {
    if (!open || !target || !targetStatus || terminalCloseHandled.current) return;
    if (!isTerminalTaskStatus(targetStatus)) return;
    terminalCloseHandled.current = true;
    onClose();
  }, [onClose, open, target, targetStatus]);

  if (!open || !target || !task) return null;
  if (target.kind === "candidate" && !activeCandidate) return null;

  const isCandidate = target.kind === "candidate" && activeCandidate !== null;
  const displayIndex = isCandidate ? target.candidateIndex + 1 : 0;
  const actions = isCandidate ? activeCandidate.allowed_actions : task.allowed_actions;
  const canQuery = actions.includes("refresh");
  const canAbandon = actions.includes("abandon");
  const busy = refreshing || abandoning || pendingAction !== undefined;
  const statusLabel = isCandidate ? candidateStatusLabel(activeCandidate) : taskStatusLabel(task);
  const errorSource = isCandidate ? activeCandidate : task;

  const runQuery = async () => {
    if (busy || !canQuery) return;
    const sessionSeq = sessionSeqRef.current;
    setRefreshing(true);
    setQueryError("");
    setActionError("");
    try {
      const result = await onRefresh(target);
      if (sessionSeqRef.current !== sessionSeq) return;
      if (result.error) setQueryError(result.error);
      else setHasQueried(true);
    } catch {
      if (sessionSeqRef.current !== sessionSeq) return;
      setQueryError(activeMessages().tasksAbandonRefreshFailed());
    } finally {
      if (sessionSeqRef.current === sessionSeq) {
        setRefreshing(false);
      }
    }
  };

  const runAbandon = async () => {
    if (busy || !canAbandon) return;
    const sessionSeq = sessionSeqRef.current;
    const currentTarget = target;
    setAbandoning(true);
    setQueryError("");
    setActionError("");
    try {
      const result = await onConfirm(currentTarget);
      if (sessionSeqRef.current !== sessionSeq) return;
      if (result.error) {
        setActionError(activeMessages().tasksAbandonFailedWithReason(result.error));
      } else if (result.task) {
        const nextStatus =
          currentTarget.kind === "candidate"
            ? result.task.candidates.find(
                (item) => item.candidate_index === currentTarget.candidateIndex,
              )?.status
            : result.task.status;
        if (nextStatus && isTerminalTaskStatus(nextStatus)) {
          onClose();
        }
      }
    } catch {
      if (sessionSeqRef.current !== sessionSeq) return;
      setActionError(activeMessages().tasksAbandonFailedRetry());
    } finally {
      if (sessionSeqRef.current === sessionSeq) {
        setAbandoning(false);
      }
    }
  };

  const title = isCandidate
    ? messages.tasksAbandonCandidateDialogTitle(displayIndex)
    : messages.tasksAbandonDialogTitle();
  const subtitle = `${nodeKindTaskTitle(task.node_kind)} · ${task.model_id}`;
  const description = isCandidate
    ? messages.tasksAbandonCandidateDialogDescription(displayIndex)
    : messages.tasksAbandonDialogDescription();

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <DialogContent
        size="compact"
        backdropClassName="z-[115]"
        viewportClassName="z-[115]"
        data-testid="task-abandon-dialog"
        aria-busy={busy}
      >
        <DialogHeader
          closeLabel={messages.sharedActionBack()}
          closeDisabled={busy}
          onClose={onClose}
        >
          <div className="flex items-start gap-[11px]">
            <span
              className="grid size-8 flex-none place-items-center rounded-sm bg-status-warning-soft text-status-warning"
              aria-hidden="true"
            >
              <CircleAlert size={18} />
            </span>
            <div className="min-w-0">
              <DialogTitle className="mt-0 mb-[3px] text-sm leading-[1.4] font-semibold text-ink-primary">
                {title}
              </DialogTitle>
              <p className="m-0 font-mono text-[11px] leading-[1.4] text-ink-muted tabular-nums">
                {subtitle}
              </p>
            </div>
          </div>
        </DialogHeader>

        <DialogDescription className="mt-4 mb-0 rounded-sm border border-status-warning-border bg-status-warning-soft px-2.5 py-[9px] text-xs leading-[1.55] text-ink-secondary">
          {description}
        </DialogDescription>

        <TaskAbandonStatus
          statusLabel={statusLabel}
          errorSource={errorSource}
          hasQueried={hasQueried}
          queryError={queryError}
          actionError={actionError}
        />

        <TaskAbandonActions
          busy={busy}
          canQuery={canQuery}
          canAbandon={canAbandon}
          refreshing={refreshing}
          abandoning={abandoning}
          pendingAction={pendingAction}
          onClose={onClose}
          onQuery={() => void runQuery()}
          onAbandon={() => void runAbandon()}
        />
      </DialogContent>
    </Dialog>
  );
}
