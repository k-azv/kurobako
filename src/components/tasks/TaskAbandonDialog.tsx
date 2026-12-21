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
  isTerminalTaskStatus,
  nodeKindTaskTitle,
  taskStatusLabel,
  useTaskErrorMessage,
  type TaskAction,
} from "@/lib/taskState";
import { activeMessages, useLocale } from "@/lib/i18n";
import type { TaskSummary } from "@/api/client";

export interface TaskActionResult {
  task?: TaskSummary;
  error?: string;
}

export interface TaskAbandonDialogProps {
  open: boolean;
  task: TaskSummary | null;
  pendingAction?: TaskAction;
  onClose: () => void;
  onRefresh: (taskID: string) => Promise<TaskActionResult>;
  onConfirm: (taskID: string) => Promise<TaskActionResult>;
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
  task: TaskSummary;
  hasQueried: boolean;
  queryError: string;
  actionError: string;
}

function TaskAbandonStatus({
  task,
  hasQueried,
  queryError,
  actionError,
}: TaskAbandonStatusProps): React.JSX.Element {
  const { messages } = useLocale();
  const errorMessage = useTaskErrorMessage(task);
  return (
    <>
      <div
        className="mt-3 flex min-h-7 items-center gap-2 text-[11px] text-ink-muted"
        data-testid="task-abandon-status"
      >
        <span>{messages.tasksAbandonLatestStatusLabel()}</span>
        <strong className="text-[11px] font-semibold text-ink-primary">
          {taskStatusLabel(task)}
        </strong>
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

export function TaskAbandonDialog({
  open,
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

  useEffect(() => {
    setRefreshing(false);
    setAbandoning(false);
    setQueryError("");
    setActionError("");
    setHasQueried(false);
    terminalCloseHandled.current = false;
  }, [open, task?.id]);

  useEffect(() => {
    if (!open || !task || terminalCloseHandled.current) return;
    if (!isTerminalTaskStatus(task.status)) return;
    terminalCloseHandled.current = true;
    onClose();
  }, [onClose, open, task]);

  if (!open || !task) return null;

  const actions = task.allowed_actions;
  const canQuery = actions.includes("refresh");
  const canAbandon = actions.includes("abandon");
  const busy = refreshing || abandoning || pendingAction !== undefined;

  const runQuery = async () => {
    if (busy || !canQuery) return;
    setRefreshing(true);
    setQueryError("");
    setActionError("");
    try {
      const result = await onRefresh(task.id);
      if (result.error) setQueryError(result.error);
      else setHasQueried(true);
    } catch {
      setQueryError(activeMessages().tasksAbandonRefreshFailed());
    } finally {
      setRefreshing(false);
    }
  };

  const runAbandon = async () => {
    if (busy || !canAbandon) return;
    setAbandoning(true);
    setQueryError("");
    setActionError("");
    try {
      const result = await onConfirm(task.id);
      if (result.error) {
        setActionError(activeMessages().tasksAbandonFailedWithReason(result.error));
      } else if (result.task && isTerminalTaskStatus(result.task.status)) {
        onClose();
      }
    } catch {
      setActionError(activeMessages().tasksAbandonFailedRetry());
    } finally {
      setAbandoning(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <DialogContent size="compact" data-testid="task-abandon-dialog" aria-busy={busy}>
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
                {messages.tasksAbandonDialogTitle()}
              </DialogTitle>
              <p className="m-0 font-mono text-[11px] leading-[1.4] text-ink-muted tabular-nums">
                {nodeKindTaskTitle(task.node_kind)} · {task.model_id}
              </p>
            </div>
          </div>
        </DialogHeader>

        <DialogDescription className="mt-4 mb-0 rounded-sm bg-status-warning-soft px-2.5 py-[9px] text-xs leading-[1.55] text-ink-secondary ring-1 ring-inset ring-status-warning-border">
          {messages.tasksAbandonDialogDescription()}
        </DialogDescription>

        <TaskAbandonStatus
          task={task}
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
