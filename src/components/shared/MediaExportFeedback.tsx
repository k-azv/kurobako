import { Check, CircleAlert, LoaderCircle } from "@/components/ui/icons";
import { cn } from "@/lib/utils";
import type { MediaExportSnapshot } from "./mediaExport";

interface MediaExportFeedbackProps {
  state: MediaExportSnapshot;
  placement: "viewer" | "canvas";
}

export function MediaExportFeedback({
  state,
  placement,
}: MediaExportFeedbackProps): React.JSX.Element | null {
  if (state.status === "idle") return null;

  const failed = state.status === "failed";
  const busy = state.status === "choosing" || state.status === "writing";
  const details = exportFeedbackDetails(state);
  const saved = state.status === "saved";

  return (
    <div
      className={cn(
        "flex min-w-0 items-start gap-2 rounded-sm border border-border-subtle bg-glass-panel text-[11px] leading-[1.45] text-ink-primary select-text",
        placement === "viewer"
          ? "mx-3.5 mt-2 flex-none px-2.5 py-2"
          : "pointer-events-none absolute bottom-[72px] left-1/2 z-[81] w-max max-w-[min(620px,calc(100%-48px))] -translate-x-1/2 px-3 py-[9px] shadow-hud-pill",
        saved && "border-status-done/25",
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
        <span>{details.message}</span>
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

function exportFeedbackDetails(state: Exclude<MediaExportSnapshot, { status: "idle" }>) {
  switch (state.status) {
    case "choosing":
      return {
        message: `正在选择保存位置${state.fileName ? `：${state.fileName}` : ""}`,
        path: "",
      };
    case "writing":
      return {
        message: `正在写入${state.fileName ? `：${state.fileName}` : ""}`,
        path: "",
      };
    case "saved":
      return {
        message: `已保存${state.receipt.fileName ? `：${state.receipt.fileName}` : ""}`,
        path: state.receipt.path,
      };
    case "failed":
      return {
        message: `另存为失败：${state.message}`,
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
