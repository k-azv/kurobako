import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { CircleAlert, LoaderCircle } from "@/components/ui/icons";
import type { TaskSummary } from "@/api/client";
import { formatApiError } from "@/lib/errorMessages";
import { useLocale } from "@/lib/i18n";
import { nodeKindTaskTitle } from "@/lib/taskState";

export type StoppedTextDecision = "keep" | "restore";

export interface TextStopDecisionDialogProps {
  open: boolean;
  task: TaskSummary | null;
  frozenText: string;
  onResolve: (decision: StoppedTextDecision) => Promise<{ error?: string } | void>;
}

export function TextStopDecisionDialog({
  open,
  task,
  frozenText,
  onResolve,
}: TextStopDecisionDialogProps): React.JSX.Element | null {
  const { messages } = useLocale();
  const [resolving, setResolving] = useState<StoppedTextDecision | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    setResolving(null);
    setError("");
  }, [open, task?.id, frozenText]);

  if (!open || !task) return null;

  const busy = resolving !== null;

  const runResolve = async (decision: StoppedTextDecision): Promise<void> => {
    if (busy) return;
    setResolving(decision);
    setError("");
    try {
      const result = await onResolve(decision);
      if (result?.error) setError(result.error);
    } catch (cause) {
      setError(formatApiError(cause, "task"));
    } finally {
      setResolving(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={() => {}}>
      <DialogContent
        size="compact"
        className="w-[min(500px,100%)]"
        data-testid="text-stop-decision-dialog"
        aria-busy={busy}
      >
        <div className="flex items-start gap-[11px]">
          <span
            className="grid size-8 flex-none place-items-center rounded-sm bg-status-warning-soft text-status-warning"
            aria-hidden="true"
          >
            <CircleAlert size={18} />
          </span>
          <div className="min-w-0">
            <DialogTitle className="mt-0 mb-[3px] text-[15px] leading-[1.35] font-semibold text-ink-primary">
              {messages.tasksStopDecisionDialogTitle()}
            </DialogTitle>
            <p className="m-0 font-mono text-[11px] leading-[1.4] text-ink-muted tabular-nums">
              {nodeKindTaskTitle(task.node_kind)} · {task.model_id}
            </p>
          </div>
        </div>

        <DialogDescription className="mt-4 mb-0 text-xs leading-[1.55] text-ink-secondary">
          {messages.tasksStopDecisionDialogDescription()}
        </DialogDescription>

        <section
          className="mt-3 rounded-sm bg-input px-3 py-2.5 ring-1 ring-inset ring-rim-resting"
          aria-label={messages.tasksStopDecisionPreviewLabel()}
        >
          <p className="m-0 text-[11px] font-semibold text-ink-muted">
            {messages.tasksStopDecisionPreviewLabel()}
          </p>
          <div
            className="mt-1.5 max-h-[240px] overflow-y-auto pr-1 text-xs leading-[1.6] whitespace-pre-wrap text-ink-primary select-text [overflow-wrap:anywhere] [scrollbar-width:thin]"
            data-testid="text-stop-decision-preview"
          >
            {frozenText}
          </div>
        </section>

        {error ? (
          <p
            className="mt-3 mb-0 rounded-sm bg-status-failed-soft px-2 py-[7px] text-[11px] leading-normal text-status-failed [overflow-wrap:anywhere]"
            data-testid="text-stop-decision-error"
            role="alert"
          >
            {error}
          </p>
        ) : null}

        <footer className="mt-[18px] flex flex-wrap justify-end gap-1.5">
          <Button
            variant="secondary"
            size="sm"
            data-testid="text-stop-decision-restore"
            disabled={busy}
            onClick={() => void runResolve("restore")}
          >
            {resolving === "restore" ? <LoaderCircle className="spin" size={12} /> : null}
            {messages.tasksStopDecisionRestoreButton()}
          </Button>
          <Button
            variant="primary"
            size="sm"
            data-testid="text-stop-decision-keep"
            disabled={busy}
            onClick={() => void runResolve("keep")}
          >
            {resolving === "keep" ? <LoaderCircle className="spin" size={12} /> : null}
            {messages.tasksStopDecisionKeepButton()}
          </Button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
