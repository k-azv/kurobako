import { Check, CircleAlert, LoaderCircle } from "@/components/ui/icons";
import type { MediaExportSnapshot } from "./mediaExportCoordinator";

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
  const className = [
    "media-export-feedback",
    `is-${placement}`,
    failed ? "is-error" : "",
    state.status === "saved" ? "is-saved" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={className}
      role={failed ? "alert" : "status"}
      aria-live={failed ? "assertive" : "polite"}
      aria-atomic="true"
      aria-busy={busy}
      data-state={state.status}
      data-testid="media-export-feedback"
    >
      <span className="media-export-feedback-icon" aria-hidden="true">
        {exportFeedbackIcon(state)}
      </span>
      <span className="media-export-feedback-copy">
        <span>{details.message}</span>
        {details.path ? <code className="media-export-feedback-path">{details.path}</code> : null}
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
