import type { ReactNode } from "react";
import { Check, CircleAlert } from "@/components/ui/icons";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { formatVersionBranchFeedback, type BranchVersionFeedback } from "./versionBranchFeedback";

export type ViewerBranchInlineFeedback =
  | { kind: "success"; nodeID: string; versionID: string; data: BranchVersionFeedback }
  | { kind: "error"; nodeID: string; versionID: string; message: string };

interface ViewerStatusBannerProps {
  placement: "viewer" | "canvas";
  tone: "neutral" | "success" | "error";
  busy?: boolean;
  icon: ReactNode;
  state: string;
  testID: string;
  className?: string;
  children: ReactNode;
}

export function ViewerStatusBanner({
  placement,
  tone,
  busy,
  icon,
  state,
  testID,
  className,
  children,
}: ViewerStatusBannerProps): React.JSX.Element {
  const failed = tone === "error";
  const succeeded = tone === "success";

  return (
    <div
      className={cn(
        "ui-feedback-toast flex min-w-0 items-start gap-2 rounded-md border border-border-subtle bg-elevated text-[11px] leading-[1.45] text-ink-primary select-text",
        placement === "viewer"
          ? "mx-3.5 mt-2 flex-none px-2.5 py-2"
          : "w-max max-w-[min(620px,100%)] px-3 py-2 shadow-hud-pill",
        succeeded && "border-status-done/28",
        failed && "border-status-failed-border bg-sunken text-status-failed",
        className,
      )}
      role={failed ? "alert" : "status"}
      aria-live={failed ? "assertive" : "polite"}
      aria-atomic="true"
      aria-busy={busy}
      data-placement={placement}
      data-state={state}
      data-testid={testID}
    >
      <span
        className={cn(
          "grid flex-none place-items-center pt-px text-ink-secondary",
          succeeded && "text-status-done",
          failed && "text-status-failed",
        )}
        aria-hidden="true"
      >
        {icon}
      </span>
      {children}
    </div>
  );
}

export function ViewerBranchFeedback({
  feedback,
}: {
  feedback: ViewerBranchInlineFeedback;
}): React.JSX.Element {
  useLocale();
  const failed = feedback.kind === "error";
  const text = failed ? feedback.message : formatVersionBranchFeedback(feedback.data);

  return (
    <ViewerStatusBanner
      placement="viewer"
      tone={failed ? "error" : "success"}
      icon={failed ? <CircleAlert size={14} /> : <Check size={14} />}
      state={failed ? "failed" : "branched"}
      testID="viewer-branch-feedback"
      className="mb-2"
    >
      <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
    </ViewerStatusBanner>
  );
}
