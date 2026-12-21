import { Check, CircleAlert, LoaderCircle } from "@/components/ui/icons";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import type { MediaExportSnapshot } from "./mediaExport";

type ActiveMessages = ReturnType<typeof useLocale>["messages"];

interface MediaExportFeedbackProps {
  state: MediaExportSnapshot;
  placement: "viewer" | "canvas";
}

export function MediaExportFeedback({
  state,
  placement,
}: MediaExportFeedbackProps): React.JSX.Element | null {
  const { messages } = useLocale();
  if (state.status === "idle") return null;

  const failed = state.status === "failed";
  const busy = state.status === "choosing" || state.status === "writing";
  const details = exportFeedbackDetails(state, messages);
  const saved = state.status === "saved";

  return (
    <div
      className={cn(
        "ui-feedback-toast flex min-w-0 items-start gap-2 rounded-md border border-border-subtle bg-elevated text-[11px] leading-[1.45] text-ink-primary select-text",
        placement === "viewer"
          ? "mx-3.5 mt-2 flex-none px-2.5 py-2"
          : "w-max max-w-[min(620px,100%)] px-3 py-2 shadow-hud-pill",
        saved && "border-status-done/28",
        failed && "border-status-failed-border bg-sunken text-status-failed",
      )}
      role={failed ? "alert" : "status"}
      aria-live={failed ? "assertive" : "polite"}
      aria-atomic="true"
      aria-busy={busy}
      data-placement={placement}
      data-state={state.status}
      data-testid="media-export-feedback"
    >
      <span
        className={cn(
          "grid flex-none place-items-center pt-px text-ink-secondary",
          saved && "text-status-done",
          failed && "text-status-failed",
        )}
        aria-hidden="true"
      >
        {exportFeedbackIcon(state)}
      </span>
      <span className="grid min-w-0 gap-0.5">
        <span className="[overflow-wrap:anywhere]">{details.message}</span>
        {details.path ? (
          <code
            className={cn(
              "font-mono text-[11px] not-italic [overflow-wrap:anywhere]",
              failed ? "text-status-failed/75" : "text-ink-secondary",
            )}
          >
            {details.path}
          </code>
        ) : null}
      </span>
    </div>
  );
}

function exportFeedbackDetails(
  state: Exclude<MediaExportSnapshot, { status: "idle" }>,
  messages: ActiveMessages,
) {
  switch (state.status) {
    case "choosing":
      return {
        message: state.fileName
          ? messages.sharedMediaExportChoosingFile(state.fileName)
          : messages.sharedMediaExportChoosing(),
        path: "",
      };
    case "writing":
      return {
        message: state.fileName
          ? messages.sharedMediaExportWritingFile(state.fileName)
          : messages.sharedMediaExportWriting(),
        path: "",
      };
    case "saved":
      return {
        message: state.receipt.fileName
          ? messages.sharedMediaExportSavedFile(state.receipt.fileName)
          : messages.sharedMediaExportSaved(),
        path: state.receipt.path,
      };
    case "failed":
      return {
        message: messages.sharedMediaExportFailedWithReason(state.message),
        path: state.path || "",
      };
  }
}

function exportFeedbackIcon(state: Exclude<MediaExportSnapshot, { status: "idle" }>) {
  switch (state.status) {
    case "saved":
      return <Check size={14} />;
    case "failed":
      return <CircleAlert size={14} />;
    case "choosing":
    case "writing":
      return <LoaderCircle className="spin" size={14} />;
  }
}
