import type { RefObject } from "react";
import type { MediaPreview, NodeVersion } from "@/api/client";
import type { ViewerMedia } from "@/components/shared/workspaceContracts";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  LoaderCircle,
  SquareArrowUpRight,
} from "@/components/ui/icons";
import { TooltipHint } from "@/components/ui/tooltip";
import {
  formatByteSize,
  formatDimensions,
  formatDuration,
  formatFrameRate,
} from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import type { MediaKind } from "@/lib/mediaAssets";
import { cn } from "@/lib/utils";

export interface MediaViewerFooterProps {
  kind: ViewerMedia["kind"];
  media: MediaPreview;
  versions: NodeVersion[];
  previewVersion: NodeVersion | null;
  previousVersion: NodeVersion | null;
  nextVersion: NodeVersion | null;
  selectedVersionID: string;
  showBranchVersion: boolean;
  branching: boolean;
  onBranchVersion: () => void;
  canSelectVersion: boolean;
  showSelectVersion: boolean;
  selectionAnchor: RefObject<HTMLDivElement | null>;
  onNavigate: (step: -1 | 1) => void;
  onSelectVersion: () => void;
}

export function MediaViewerFooter({
  kind,
  media,
  versions,
  previewVersion,
  previousVersion,
  nextVersion,
  selectedVersionID,
  showBranchVersion,
  branching,
  onBranchVersion,
  canSelectVersion,
  showSelectVersion,
  selectionAnchor,
  onNavigate,
  onSelectVersion,
}: MediaViewerFooterProps): React.JSX.Element {
  const { messages } = useLocale();
  const viewerName = media.name || messages.viewerMediaFallbackName();
  let selectionWrapClass = "flex flex-none";
  if (showSelectVersion && showBranchVersion) selectionWrapClass = "ml-2 flex flex-none";
  else if (showSelectVersion && versions.length) selectionWrapClass = "ml-3 flex flex-none";
  const stepButtonClass =
    "grid size-6 flex-none cursor-pointer place-items-center rounded-xs border border-transparent bg-interactive-rest p-0 text-ink-secondary transition-[background-color,border-color,color,transform] duration-150 ease-optical hover:not-disabled:border-border-subtle hover:not-disabled:bg-interactive-active hover:not-disabled:text-ink-primary active:not-disabled:scale-[0.94] disabled:cursor-default disabled:opacity-35";

  return (
    <footer
      className="flex min-h-[46px] flex-none items-center justify-between gap-3 border-t border-border-subtle bg-base px-4 py-2 select-text"
      data-testid="viewer-footer"
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-0.5">
        <span
          className="max-w-[min(340px,42vw)] truncate text-[12.5px] leading-[1.35] font-semibold tracking-[-0.005em] text-ink-primary select-text"
          title={viewerName}
        >
          {viewerName}
        </span>
        <span className="text-ink-muted/60 select-none" aria-hidden="true">
          ·
        </span>
        <div
          className="cursor-text font-mono text-[11px] leading-[1.35] text-ink-secondary tabular-nums select-text [overflow-wrap:anywhere]"
          data-testid="viewer-specs"
        >
          {viewerSpecs(kind, media)}
        </div>
      </div>
      {versions.length || showBranchVersion || (previewVersion && canSelectVersion) ? (
        <div className="flex flex-none items-center">
          {versions.length ? (
            <div
              className="flex items-center gap-1.5"
              role="group"
              aria-label={messages.viewerVersionNavAriaLabel()}
            >
              <TooltipHint label={messages.viewerVersionPrevious()} delay={300} sideOffset={6}>
                <button
                  type="button"
                  className={stepButtonClass}
                  data-testid="viewer-version-previous"
                  aria-label={messages.viewerVersionPrevious()}
                  disabled={!previousVersion}
                  onClick={() => onNavigate(-1)}
                >
                  <ArrowLeft size={13} />
                </button>
              </TooltipHint>
              <span
                className="inline-flex min-w-[92px] items-baseline justify-center gap-px font-mono text-[11px] whitespace-nowrap text-ink-secondary tabular-nums"
                data-testid="viewer-version-status"
                role="status"
                aria-live="polite"
              >
                <b className="font-semibold text-ink-primary">
                  {previewVersion
                    ? messages.sharedVersionBadge(previewVersion.version_number)
                    : messages.viewerVersionHistoryFallback()}
                </b>
                <span>{messages.viewerVersionTotal(versions.length)}</span>
                {previewVersion?.id === selectedVersionID ? (
                  <Chip
                    size="xs"
                    variant="status"
                    className="ml-1.5 h-auto bg-interactive-active px-1.5 py-px font-sans text-[11px] leading-tight text-ink-primary ring-0"
                    data-testid="viewer-version-selected"
                  >
                    {messages.viewerVersionSelectedBadge()}
                  </Chip>
                ) : null}
              </span>
              <TooltipHint label={messages.viewerVersionNext()} delay={300} sideOffset={6}>
                <button
                  type="button"
                  className={stepButtonClass}
                  data-testid="viewer-version-next"
                  aria-label={messages.viewerVersionNext()}
                  disabled={!nextVersion}
                  onClick={() => onNavigate(1)}
                >
                  <ArrowRight size={13} />
                </button>
              </TooltipHint>
            </div>
          ) : null}
          {showBranchVersion ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className={cn(
                "h-[28px] gap-1.5 rounded-pill! px-3 text-[11px] font-semibold",
                versions.length && "ml-3",
              )}
              data-media-focus="outer"
              data-testid="viewer-branch-version"
              aria-busy={branching || undefined}
              disabled={branching}
              onClick={onBranchVersion}
            >
              {branching ? (
                <LoaderCircle className="spin" size={13} />
              ) : (
                <SquareArrowUpRight size={13} />
              )}
              <span>{messages.nodeCardBranchVersion()}</span>
            </Button>
          ) : null}
          {previewVersion && canSelectVersion ? (
            <div ref={selectionAnchor} className={selectionWrapClass}>
              {showSelectVersion ? (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  className="h-[28px] gap-1.5 rounded-pill! px-3 text-[11px] font-semibold"
                  data-testid="viewer-use-version"
                  onClick={onSelectVersion}
                >
                  <Check size={13} />
                  <span>{messages.viewerUseThisVersion()}</span>
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </footer>
  );
}

function viewerSpecs(kind: MediaKind, media: MediaPreview): string {
  return [
    formatDimensions(media.width, media.height),
    kind === "video" ? formatFrameRate(media.fps) : "",
    kind !== "image" && media.duration_ms > 0 ? formatDuration(media.duration_ms) : "",
    formatByteSize(media.size_bytes),
  ]
    .filter(Boolean)
    .join(" · ");
}
