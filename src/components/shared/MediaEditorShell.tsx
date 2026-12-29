import {
  memo,
  useEffect,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { ConfirmDialog } from "@/components/shared/ConfirmDialog";
import {
  effectivePlaybackVolumePct,
  persistPlaybackVolume,
  setPlaybackVolumePct,
  togglePlaybackMuted,
  usePlaybackVolume,
} from "@/components/shared/playbackVolume";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  LoaderCircle,
  Pause,
  Play,
  Repeat,
  SkipBack,
  Volume1,
  Volume2,
  VolumeX,
  XIcon,
} from "@/components/ui/icons";
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@/components/ui/slider";
import { TooltipHint } from "@/components/ui/tooltip";
import { formatPercent, formatShortcutHint } from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export const MEDIA_EDITOR_RULER_STOPS = [0, 0.25, 0.5, 0.75, 1] as const;

export const MEDIA_EDITOR_A1_DECORATIVE_BARS = Array.from({ length: 56 }, (_unused, index) => {
  const wave = Math.sin(index * 0.38) * 0.26 + Math.cos(index * 0.74) * 0.18;
  const jitter = (((index * 31 + 11) % 23) / 23) * 0.32;
  return Math.max(16, Math.min(96, Math.round((0.42 + wave + jitter) * 100)));
});

export const DecorativeWaveformBars = memo(function DecorativeWaveformBars({
  bars,
  barClassName,
}: {
  readonly bars: readonly number[];
  readonly barClassName: string;
}): React.JSX.Element {
  return (
    <>
      {bars.map((heightPct, index) => (
        <span key={index} className={barClassName} style={{ height: `${heightPct}%` }} />
      ))}
    </>
  );
});

export interface MediaEditorShellProps {
  open: boolean;
  title: string;
  sourceName?: string;
  closeLabel: string;
  closeButtonTestID?: string;
  busy?: boolean;
  hasUnsavedChanges: boolean;
  testID?: string;
  dialogClassName?: string;
  headerClassName?: string;
  bodyClassName?: string;
  headerCenter?: ReactNode;
  initialFocus?: RefObject<HTMLElement | null>;
  disableEscapeDismiss?: boolean;
  onRequestClose: () => void;
  onEscapeDismiss?: () => void;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  inspector?: ReactNode;
  children: ReactNode;
}

export function MediaEditorShell({
  open,
  title,
  sourceName,
  closeLabel,
  closeButtonTestID,
  busy = false,
  hasUnsavedChanges,
  testID,
  dialogClassName,
  headerClassName,
  bodyClassName,
  headerCenter,
  initialFocus,
  disableEscapeDismiss,
  onRequestClose,
  onEscapeDismiss,
  onKeyDown,
  inspector,
  children,
}: MediaEditorShellProps): React.JSX.Element {
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busy) onRequestClose();
      }}
    >
      <DialogContent
        size="stage"
        className={cn("media-editor-dialog", dialogClassName)}
        data-testid={testID}
        data-unsaved={hasUnsavedChanges ? "true" : "false"}
        disableEscapeDismiss={disableEscapeDismiss ?? busy}
        onEscapeDismiss={onEscapeDismiss ?? onRequestClose}
        initialFocus={initialFocus}
        onKeyDown={onKeyDown}
      >
        <header className={cn("media-editor-header", headerClassName)}>
          <div className="media-editor-header-left">
            <DialogTitle className="media-editor-title">{title}</DialogTitle>
            {sourceName ? <span className="media-editor-source">{sourceName}</span> : null}
          </div>
          {headerCenter ? <div className="media-editor-header-center">{headerCenter}</div> : null}
          <button
            type="button"
            className="media-editor-icon-btn"
            data-testid={closeButtonTestID}
            aria-label={closeLabel}
            disabled={busy}
            onClick={() => {
              if (!busy) onRequestClose();
            }}
          >
            <XIcon size={15} aria-hidden="true" />
          </button>
        </header>

        <div className={cn("media-editor-body", bodyClassName)}>
          {inspector !== undefined ? (
            <>
              <section className="media-editor-stage-col">{children}</section>
              {inspector}
            </>
          ) : (
            children
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export interface MediaEditorViewerHeaderProps {
  durationText: string;
  durationAriaLabel?: string;
  durationTestID?: string;
  playheadText: string;
  playheadAriaLabel?: string;
  playheadTestID?: string;
}

export function MediaEditorViewerHeader({
  durationText,
  durationAriaLabel,
  durationTestID,
  playheadText,
  playheadAriaLabel,
  playheadTestID,
}: MediaEditorViewerHeaderProps): React.JSX.Element {
  return (
    <div className="media-editor-viewer-hd">
      <span
        className="media-editor-viewer-dur"
        data-testid={durationTestID}
        aria-label={durationAriaLabel}
      >
        {durationText}
      </span>
      <span className="media-editor-viewer-mid" />
      <span
        className="media-editor-viewer-tc"
        data-testid={playheadTestID}
        aria-label={playheadAriaLabel}
      >
        {playheadText}
      </span>
    </div>
  );
}

export interface MediaEditorTransportProps {
  paused: boolean;
  disabled?: boolean;
  loop: boolean;
  playLabel: string;
  pauseLabel: string;
  homeTestID?: string;
  playTestID?: string;
  loopTestID?: string;
  volumeTestID?: string;
  right?: ReactNode;
  onJumpToStart: () => void;
  onTogglePlay: () => void;
  onToggleLoop: () => void;
}

function resolveVolumeIcon(effectivePct: number) {
  if (effectivePct === 0) return VolumeX;
  if (effectivePct < 55) return Volume1;
  return Volume2;
}

export function MediaEditorTransport({
  paused,
  disabled = false,
  loop,
  playLabel,
  pauseLabel,
  homeTestID,
  playTestID,
  loopTestID,
  volumeTestID,
  right,
  onJumpToStart,
  onTogglePlay,
  onToggleLoop,
}: MediaEditorTransportProps): React.JSX.Element {
  const { messages } = useLocale();
  const volumeState = usePlaybackVolume();
  const effectivePct = effectivePlaybackVolumePct(volumeState);
  const VolumeIcon = resolveVolumeIcon(effectivePct);
  const volumeMuteLabel = volumeState.muted
    ? messages.sharedVolumeUnmute()
    : messages.sharedVolumeMute();

  useEffect(() => {
    return () => {
      persistPlaybackVolume();
    };
  }, []);

  const volumeControls = (
    <>
      <TooltipHint label={volumeMuteLabel} delay={300} side="top" sideOffset={6}>
        <button
          type="button"
          className={cn("media-editor-icon-btn", volumeState.muted && "is-muted")}
          data-testid={volumeTestID ? `${volumeTestID}-mute` : undefined}
          aria-label={volumeMuteLabel}
          aria-pressed={volumeState.muted}
          onClick={() => togglePlaybackMuted()}
        >
          <VolumeIcon size={13} aria-hidden="true" />
        </button>
      </TooltipHint>
      <Slider
        className="media-editor-volume-slider"
        min={0}
        max={100}
        step={5}
        largeStep={10}
        value={effectivePct}
        onValueChange={(nextValue, details) => {
          setPlaybackVolumePct(nextValue, {
            persist: details.reason !== "drag",
          });
        }}
        onValueCommitted={() => {
          persistPlaybackVolume();
        }}
      >
        <SliderControl
          className="media-editor-slider-control"
          data-testid={volumeTestID ? `${volumeTestID}-slider` : undefined}
        >
          <SliderTrack className="media-editor-slider-track">
            <SliderIndicator />
            <SliderThumb
              aria-label={messages.sharedVolumeLabel()}
              aria-valuetext={formatPercent(effectivePct / 100)}
              className="media-editor-slider-thumb"
            />
          </SliderTrack>
        </SliderControl>
      </Slider>
    </>
  );

  return (
    <div className="media-editor-transport">
      <div className="media-editor-transport-grp">{volumeControls}</div>

      <div className="media-editor-transport-grp is-center">
        <TooltipHint
          label={formatShortcutHint(messages.mediaEditorJumpToStart(), "Home")}
          delay={300}
          side="top"
          sideOffset={6}
        >
          <button
            type="button"
            className="media-editor-icon-btn"
            data-testid={homeTestID}
            aria-label={messages.mediaEditorJumpToStart()}
            disabled={disabled}
            onClick={onJumpToStart}
          >
            <SkipBack size={13} aria-hidden="true" />
          </button>
        </TooltipHint>

        <TooltipHint
          label={formatShortcutHint(paused ? playLabel : pauseLabel, "Space")}
          delay={300}
          side="top"
          sideOffset={6}
        >
          <button
            type="button"
            className="media-editor-play-btn"
            data-testid={playTestID}
            aria-label={paused ? playLabel : pauseLabel}
            disabled={disabled}
            onClick={onTogglePlay}
          >
            {paused ? (
              <Play size={13} variant="fill" aria-hidden="true" />
            ) : (
              <Pause size={13} variant="fill" aria-hidden="true" />
            )}
          </button>
        </TooltipHint>

        <TooltipHint label={messages.mediaEditorLoop()} delay={300} side="top" sideOffset={6}>
          <button
            type="button"
            className={cn("media-editor-icon-btn", loop && "is-active")}
            data-testid={loopTestID}
            aria-label={messages.mediaEditorLoop()}
            aria-pressed={loop}
            disabled={disabled}
            onClick={onToggleLoop}
          >
            <Repeat size={13} aria-hidden="true" />
          </button>
        </TooltipHint>
      </div>

      <div className="media-editor-transport-grp is-right">{right}</div>
    </div>
  );
}

export interface MediaEditorUnsavedDialogProps {
  open: boolean;
  description: string;
  discardLabel?: string;
  commitLabel: string;
  commitDisabled?: boolean;
  busy?: boolean;
  testIDPrefix: string;
  onDiscard: () => void;
  onKeepEditing: () => void;
  onCommit: () => void;
}

export function MediaEditorUnsavedDialog({
  open,
  description,
  discardLabel,
  commitLabel,
  commitDisabled = false,
  busy = false,
  testIDPrefix,
  onDiscard,
  onKeepEditing,
  onCommit,
}: MediaEditorUnsavedDialogProps): React.JSX.Element {
  const { messages } = useLocale();
  return (
    <ConfirmDialog
      open={open}
      tone="warning"
      title={messages.mediaEditorUnsavedTitle()}
      subtitle={messages.mediaEditorUnsavedSubtitle()}
      description={description}
      closeLabel={messages.sharedActionClose()}
      busy={busy}
      testID={`${testIDPrefix}-dialog`}
      onClose={onKeepEditing}
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <Button
            variant="ghost"
            size="sm"
            className="text-status-failed hover:not-disabled:bg-status-failed-soft hover:not-disabled:text-status-failed"
            data-testid={`${testIDPrefix}-discard`}
            disabled={busy}
            onClick={onDiscard}
          >
            {discardLabel ?? messages.mediaEditorUnsavedDiscard()}
          </Button>
          <div className="flex items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              data-testid={`${testIDPrefix}-keep`}
              disabled={busy}
              onClick={onKeepEditing}
            >
              {messages.sharedActionKeepEditing()}
            </Button>
            <Button
              variant="primary"
              size="sm"
              data-testid={`${testIDPrefix}-commit`}
              disabled={commitDisabled || busy}
              aria-busy={busy}
              onClick={onCommit}
            >
              {busy ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> : null}
              <span>{commitLabel}</span>
            </Button>
          </div>
        </div>
      }
    />
  );
}
