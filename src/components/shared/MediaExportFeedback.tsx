import { Check, CircleAlert, LoaderCircle } from "@/components/ui/icons";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import type { MediaExportSnapshot } from "./mediaExport";
import { ViewerStatusBanner } from "./ViewerStatusBanner";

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

  let tone: "neutral" | "success" | "error" = "neutral";
  if (failed) tone = "error";
  else if (saved) tone = "success";

  return (
    <ViewerStatusBanner
      placement={placement}
      tone={tone}
      busy={busy}
      icon={exportFeedbackIcon(state)}
      state={state.status}
      testID="media-export-feedback"
    >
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
    </ViewerStatusBanner>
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
