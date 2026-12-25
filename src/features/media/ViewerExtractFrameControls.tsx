import { useState, type MouseEvent as ReactMouseEvent, type ReactElement } from "react";
import { ExtractFrameMenuItems } from "@/components/shared/ExtractFrameMenuItems";
import {
  formatVideoExtractFrameCreatedNotice,
  formatVideoExtractFrameReloadFailedNotice,
  type PendingVideoFrameReload,
  type VideoExtractFrameMode,
} from "@/components/shared/videoFrameExtract";
import { ViewerStatusBanner } from "@/components/shared/ViewerStatusBanner";
import { Button } from "@/components/ui/button";
import { Camera, Check, CircleAlert, LoaderCircle } from "@/components/ui/icons";
import {
  Menu,
  MenuContent,
  MenuSubmenu,
  MenuSubmenuContent,
  MenuSubmenuTrigger,
  MenuTrigger,
} from "@/components/ui/menu";
import { TooltipHint } from "@/components/ui/tooltip";
import { useLocale } from "@/lib/i18n";
import type { ViewerExtractFrameInlineFeedback } from "./useViewerVideoFrameExtract";

export interface ViewerExtractFrameOrbMenuProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly extracting: boolean;
  readonly disabled: boolean;
  readonly currentTimeMs: number;
  readonly onContextMenu: (event: ReactMouseEvent<HTMLElement>) => void;
  readonly onSelect: (mode: VideoExtractFrameMode) => void;
}

export function ViewerExtractFrameOrbMenu({
  open,
  onOpenChange,
  extracting,
  disabled,
  currentTimeMs,
  onContextMenu,
  onSelect,
}: ViewerExtractFrameOrbMenuProps): ReactElement {
  const { messages } = useLocale();
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const label = extracting
    ? messages.viewerExtractFrameExtracting()
    : messages.canvasMenuExtractFrame();

  return (
    <Menu
      open={open && !disabled}
      onOpenChange={(nextOpen) => {
        if (nextOpen) setTooltipOpen(false);
        onOpenChange(nextOpen);
      }}
    >
      <TooltipHint
        label={label}
        delay={300}
        side="bottom"
        sideOffset={6}
        open={!open && tooltipOpen}
        onOpenChange={setTooltipOpen}
        disabled={open}
      >
        <MenuTrigger
          className="viewer-stage-orb"
          data-media-focus="outer"
          type="button"
          aria-label={label}
          aria-busy={extracting || undefined}
          disabled={disabled}
          data-testid="viewer-extract-frame-button"
          onContextMenu={onContextMenu}
        >
          {extracting ? (
            <LoaderCircle className="spin" size={14} aria-hidden="true" />
          ) : (
            <Camera size={14} aria-hidden="true" />
          )}
        </MenuTrigger>
      </TooltipHint>
      <MenuContent
        align="end"
        side="bottom"
        sideOffset={6}
        open={open && !disabled}
        data-testid="viewer-extract-frame-menu"
        aria-label={messages.canvasMenuExtractFrame()}
        onContextMenu={onContextMenu}
      >
        <ExtractFrameMenuItems
          prefix="viewer-extract-frame"
          currentTimeMs={currentTimeMs}
          disabled={disabled}
          onSelect={(mode) => {
            onOpenChange(false);
            onSelect(mode);
          }}
        />
      </MenuContent>
    </Menu>
  );
}

export interface ViewerExtractFrameStageSubmenuProps {
  readonly currentTimeMs: number;
  readonly disabled: boolean;
  readonly onSelect: (mode: VideoExtractFrameMode) => void;
}

export function ViewerExtractFrameStageSubmenu({
  currentTimeMs,
  disabled,
  onSelect,
}: ViewerExtractFrameStageSubmenuProps): ReactElement {
  const { messages } = useLocale();
  return (
    <MenuSubmenu>
      <MenuSubmenuTrigger
        testID="viewer-stage-extract-frame"
        icon={<Camera size={15} />}
        disabled={disabled}
      >
        {messages.canvasMenuExtractFrame()}
      </MenuSubmenuTrigger>
      <MenuSubmenuContent data-testid="viewer-stage-extract-frame-menu">
        <ExtractFrameMenuItems
          prefix="viewer-stage-extract-frame"
          currentTimeMs={currentTimeMs}
          disabled={disabled}
          onSelect={onSelect}
        />
      </MenuSubmenuContent>
    </MenuSubmenu>
  );
}

export interface ViewerExtractFrameFeedbackProps {
  readonly feedback: ViewerExtractFrameInlineFeedback | null;
  readonly pendingReload: PendingVideoFrameReload | null;
  readonly onRetryReload?: () => Promise<void>;
}

export function ViewerExtractFrameFeedback({
  feedback,
  pendingReload,
  onRetryReload,
}: ViewerExtractFrameFeedbackProps): ReactElement | null {
  const { messages } = useLocale();

  if (pendingReload) {
    return (
      <ViewerStatusBanner
        placement="viewer"
        tone="error"
        icon={<CircleAlert size={14} />}
        state="reload-failed"
        testID="viewer-extract-frame-feedback"
        className="mb-2 items-center"
      >
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          {formatVideoExtractFrameReloadFailedNotice(
            pendingReload.createdNodeName,
            pendingReload.renderReason(),
          )}
        </span>
        {onRetryReload ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="h-6 flex-none border border-border-strong bg-interactive-rest px-2 text-xs font-normal text-ink-primary shadow-none ring-0 hover:bg-interactive-active"
            data-testid="viewer-extract-frame-retry-reload"
            aria-busy={pendingReload.retrying || undefined}
            disabled={pendingReload.retrying}
            onClick={() => void onRetryReload()}
          >
            {pendingReload.retrying ? (
              <LoaderCircle className="spin" size={12} aria-hidden="true" />
            ) : null}
            <span>{messages.sharedReloadCanvas()}</span>
          </Button>
        ) : null}
      </ViewerStatusBanner>
    );
  }

  if (!feedback) return null;
  const failed = feedback.kind === "error";
  const text = failed
    ? feedback.message
    : formatVideoExtractFrameCreatedNotice(feedback.data.createdNodeName);

  return (
    <ViewerStatusBanner
      placement="viewer"
      tone={failed ? "error" : "success"}
      icon={failed ? <CircleAlert size={14} /> : <Check size={14} />}
      state={failed ? "failed" : "extracted"}
      testID="viewer-extract-frame-feedback"
      className="mb-2"
    >
      <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
    </ViewerStatusBanner>
  );
}
