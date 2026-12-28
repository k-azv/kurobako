import {
  useLayoutEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
} from "react";
import { useWavesurfer } from "@wavesurfer/react";
import type { MediaPreview } from "@/api/client";
import { ImageZoomControls } from "@/components/shared/ImageZoomControls";
import { MediaScrubber, seekFromElementPointer } from "@/components/shared/MediaScrubber";
import {
  useAudioWaveformOrigin,
  type AudioWaveformOriginState,
} from "@/components/shared/useAudioWaveformOrigin";
import type { UseMediaPlaybackResult } from "@/components/shared/useMediaPlayback";
import { VolumeControl } from "@/components/shared/VolumeControl";
import { ZoomableImageStage } from "@/components/shared/ZoomableImageStage";
import { Button } from "@/components/ui/button";
import { ArrowLeft, ArrowRight, Pause, Play } from "@/components/ui/icons";
import { TooltipHint } from "@/components/ui/tooltip";
import { menuPointAnchor, menuRectAnchor, type MenuAnchor } from "@/components/ui/menu";
import {
  shouldPreserveNativeContextMenu,
  shouldPreserveNativeContextMenuForKeyboard,
} from "@/lib/desktopContextMenu";
import { useLocale } from "@/lib/i18n";
import type { MediaKind } from "@/lib/mediaAssets";

export interface ViewerStageMenuState {
  anchor: MenuAnchor;
  returnFocus: HTMLElement | null;
}

interface ViewerStageVersionNavigation {
  readonly hasPrevious: boolean;
  readonly hasNext: boolean;
  readonly onNavigate: (step: -1 | 1) => void;
}

interface MediaViewerStageProps {
  kind: MediaKind;
  onMenuChange?: (menu: ViewerStageMenuState | null) => void;
  media: MediaPreview;
  imageResetKey?: string;
  versionNavigation?: ViewerStageVersionNavigation;
  playback: UseMediaPlaybackResult;
  setMediaElement: (next: HTMLMediaElement | null) => void;
  element: HTMLMediaElement | null;
}

export function MediaViewerStage({
  kind,
  onMenuChange,
  media,
  imageResetKey,
  versionNavigation,
  playback,
  setMediaElement,
  element,
}: MediaViewerStageProps): ReactElement {
  const { messages } = useLocale();
  const stage = useRef<HTMLDivElement>(null);
  const origin = useAudioWaveformOrigin(kind === "audio");

  const openStageMenuAtPoint = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (isMediaViewerStageControlTarget(event.target)) {
      event.preventDefault();
      event.stopPropagation();
      onMenuChange?.(null);
      return;
    }
    if (shouldPreserveNativeContextMenu(event.nativeEvent)) return;
    event.preventDefault();
    event.stopPropagation();
    stage.current?.focus({ preventScroll: true });
    onMenuChange?.({
      anchor: menuPointAnchor(event.clientX, event.clientY),
      returnFocus: stage.current,
    });
  };

  const openStageMenuFromKeyboard = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    if (isMediaViewerStageControlTarget(event.target)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (shouldPreserveNativeContextMenuForKeyboard(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    const bounds = stage.current?.getBoundingClientRect();
    onMenuChange?.({
      anchor: bounds ? menuRectAnchor(bounds) : menuPointAnchor(0, 0),
      returnFocus: stage.current,
    });
  };

  return (
    <div
      ref={stage}
      className="relative flex h-[min(62vh,540px)] min-h-[220px] flex-1 items-center justify-center overflow-hidden bg-canvas p-0"
      data-media-focus="inset-overlay"
      role="group"
      aria-label={messages.viewerStageAriaLabel()}
      aria-keyshortcuts={onMenuChange ? "Shift+F10" : undefined}
      data-testid="media-viewer-stage"
      tabIndex={0}
      onContextMenu={openStageMenuAtPoint}
      onKeyDown={openStageMenuFromKeyboard}
    >
      {kind === "image" ? (
        <ZoomableImageStage
          src={media.media_url}
          alt={media.name || messages.sharedMediaImageAltFallback()}
          resetKey={imageResetKey}
          stageTestID="viewer-image-stage"
          onError={() => playback.setError(messages.viewerImageLoadFailed())}
          renderOverlay={(controls) => (
            <div
              className="viewer-zoom-bar absolute right-3.5 bottom-3.5 z-[4]"
              data-testid="viewer-zoom-controls"
              data-viewer-control="true"
            >
              <ImageZoomControls controls={controls} readoutTestID="viewer-image-zoom" />
            </div>
          )}
        />
      ) : null}
      {kind === "video" ? (
        <video
          ref={setMediaElement}
          className="h-full w-full max-w-none cursor-pointer bg-canvas object-contain"
          aria-label={media.name || messages.sharedMediaVideoAltFallback()}
          playsInline
          preload="metadata"
          onClick={(event) => {
            if (event.button !== 0 || isMediaViewerStageControlTarget(event.target)) return;
            playback.toggle();
          }}
          {...playback.handlers}
        />
      ) : null}
      {kind === "audio" ? (
        <ViewerAudio
          media={media}
          playback={playback}
          setMediaElement={setMediaElement}
          origin={origin}
          element={element}
        />
      ) : null}
      {kind === "video" ? (
        <div
          className="viewer-video-bar absolute inset-x-4 bottom-3.5 z-[4] flex items-center gap-2.5 px-2.5 py-1.5"
          data-testid="media-viewer-video-controls"
          data-playing={!playback.paused ? "true" : "false"}
          data-viewer-control="true"
        >
          <button
            className="grid size-8 flex-none cursor-pointer place-items-center rounded-full border-0 bg-ink-primary p-0 text-ink-inverse transition-[background-color,transform] duration-150 ease-optical hover:bg-accent-hover active:scale-[0.94]"
            data-media-focus="outer"
            type="button"
            aria-label={
              playback.paused
                ? messages.viewerVideoPlayAriaLabel()
                : messages.viewerVideoPauseAriaLabel()
            }
            data-testid="viewer-video-play"
            onClick={playback.toggle}
          >
            {playback.paused ? (
              <Play size={16} variant="fill" />
            ) : (
              <Pause size={16} variant="fill" />
            )}
          </button>
          <MediaScrubber
            testID="viewer-video-scrubber"
            label={messages.viewerVideoScrubberLabel()}
            value={playback.position}
            max={playback.duration}
            showTime
            onSeek={playback.seek}
          />
          <VolumeControl variant="vertical" testID="viewer-volume" />
        </div>
      ) : null}
      {versionNavigation ? (
        <>
          <TooltipHint
            label={messages.viewerVersionPrevious()}
            delay={300}
            side="right"
            sideOffset={8}
          >
            <button
              type="button"
              className="viewer-stage-orb viewer-stage-nav-orb absolute top-1/2 left-3 z-[5] -translate-y-1/2"
              data-testid="viewer-stage-prev"
              data-media-focus="outer"
              data-viewer-control="true"
              aria-label={messages.viewerVersionPrevious()}
              disabled={!versionNavigation.hasPrevious}
              onClick={() => versionNavigation.onNavigate(-1)}
            >
              <ArrowLeft size={15} aria-hidden="true" />
            </button>
          </TooltipHint>
          <TooltipHint label={messages.viewerVersionNext()} delay={300} side="left" sideOffset={8}>
            <button
              type="button"
              className="viewer-stage-orb viewer-stage-nav-orb absolute top-1/2 right-3 z-[5] -translate-y-1/2"
              data-testid="viewer-stage-next"
              data-media-focus="outer"
              data-viewer-control="true"
              aria-label={messages.viewerVersionNext()}
              disabled={!versionNavigation.hasNext}
              onClick={() => versionNavigation.onNavigate(1)}
            >
              <ArrowRight size={15} aria-hidden="true" />
            </button>
          </TooltipHint>
        </>
      ) : null}
      {playback.error ? (
        <p
          className="absolute top-3 left-1/2 z-[4] m-0 max-w-[calc(100%-48px)] -translate-x-1/2 rounded-xs border border-status-failed-border bg-base px-2.5 py-1.5 text-[11px] text-status-failed shadow-card-sm"
          role="alert"
        >
          {playback.error}
        </p>
      ) : null}
    </div>
  );
}

interface ViewerAudioProps {
  setMediaElement: (next: HTMLMediaElement | null) => void;
  playback: UseMediaPlaybackResult;
  origin: AudioWaveformOriginState;
  element: HTMLMediaElement | null;
  media: MediaPreview;
}

function ViewerAudio({ setMediaElement, playback, origin, element, media }: ViewerAudioProps) {
  const { messages } = useLocale();
  let waveformContent: ReactElement;
  if (origin.ready && element) {
    waveformContent = <ViewerWaveform element={element} media={media} />;
  } else if (origin.error !== null) {
    waveformContent = (
      <div
        className="flex items-center gap-2 text-xs text-status-failed"
        role="alert"
        data-testid="viewer-waveform-error"
      >
        <span>
          {origin.error
            ? messages.viewerWaveformInitFailedWithReason(origin.error)
            : messages.viewerWaveformInitFailed()}
        </span>
        <Button
          variant="secondary"
          size="sm"
          type="button"
          data-testid="viewer-waveform-retry"
          onPointerDown={(event) => event.stopPropagation()}
          onPointerUp={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            origin.retry();
          }}
        >
          {messages.viewerWaveformRetry()}
        </Button>
      </div>
    );
  } else {
    waveformContent = (
      <div
        className="waveform-placeholder flex h-[76px] items-center gap-[3px] opacity-50"
        aria-hidden="true"
      >
        {Array.from({ length: 48 }, (_unused, index) => (
          <span
            key={index}
            className="w-[2.5px] flex-none rounded-micro bg-ink-primary"
            style={{ height: `${8 + ((index * 9) % 28)}px` }}
          />
        ))}
      </div>
    );
  }

  return (
    <div className="grid w-[min(760px,calc(100%-56px))] grid-cols-[42px_minmax(0,1fr)] items-center gap-x-3.5 gap-y-2.5">
      <audio
        className="pointer-events-none absolute size-0 opacity-0"
        aria-hidden="true"
        ref={setMediaElement}
        preload="metadata"
        {...playback.handlers}
      />
      <button
        className="grid size-[42px] flex-none cursor-pointer place-items-center rounded-full border-0 bg-ink-primary p-0 text-ink-inverse transition-[background-color,transform] duration-150 ease-optical hover:bg-accent-hover active:scale-[0.94]"
        data-media-focus="outer"
        data-viewer-control="true"
        type="button"
        aria-label={
          playback.paused
            ? messages.viewerAudioPlayAriaLabel()
            : messages.viewerAudioPauseAriaLabel()
        }
        data-testid="viewer-audio-play"
        onClick={playback.toggle}
      >
        {playback.paused ? <Play size={19} variant="fill" /> : <Pause size={19} variant="fill" />}
      </button>
      <div
        className="media-viewer-waveform nodrag min-h-[76px] w-full cursor-pointer touch-none overflow-hidden"
        data-testid="media-viewer-waveform"
        data-viewer-control="true"
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          try {
            event.currentTarget.setPointerCapture(event.pointerId);
          } catch {
            // 合成事件没有可捕获的指针句柄
          }
          seekFromElementPointer(event, event.currentTarget, playback.duration, playback.seek);
        }}
        onPointerMove={(event) => {
          if (event.buttons !== 1) return;
          seekFromElementPointer(event, event.currentTarget, playback.duration, playback.seek);
        }}
        onPointerUp={(event) => {
          if (event.button !== 0) return;
          seekFromElementPointer(event, event.currentTarget, playback.duration, playback.seek);
        }}
      >
        {waveformContent}
      </div>
      <div
        className="media-viewer-audio-controls relative z-[2] col-start-2 flex min-w-0 items-center gap-2.5 rounded-pill bg-media-overlay py-[5px] pr-2 pl-3 shadow-rim-subtle"
        data-testid="media-viewer-audio-controls"
        data-viewer-control="true"
      >
        <MediaScrubber
          testID="viewer-audio-scrubber"
          label={messages.viewerAudioScrubberLabel()}
          value={playback.position}
          max={playback.duration}
          showTime
          onSeek={playback.seek}
        />
        <VolumeControl variant="vertical" testID="viewer-volume" />
      </div>
    </div>
  );
}

function ViewerWaveform({ element, media }: { element: HTMLMediaElement; media: MediaPreview }) {
  const container = useRef<HTMLDivElement>(null);
  const { wavesurfer, isReady } = useWavesurfer({
    container,
    media: element,
    url: media.media_url,
    height: 76,
    barWidth: 2,
    barGap: 2,
    barRadius: 2,
    normalize: true,
    interact: false,
    dragToSeek: false,
  });

  useLayoutEffect(() => {
    if (!wavesurfer) return;
    const waveColor = cssColorToken("--wave-unplayed");
    const progressColor = cssColorToken("--wave-played");
    if (waveColor || progressColor) {
      wavesurfer.setOptions({
        ...(waveColor ? { waveColor } : {}),
        ...(progressColor ? { progressColor } : {}),
      });
    }
  }, [wavesurfer]);

  return (
    <div
      ref={container}
      className="w-full"
      data-testid="viewer-audio-waveform"
      data-ready={isReady}
    />
  );
}

function cssColorToken(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function isMediaViewerStageControlTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('[data-viewer-control="true"]'));
}
