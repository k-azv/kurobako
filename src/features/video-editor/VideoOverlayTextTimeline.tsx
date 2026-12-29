import {
  useCallback,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { MEDIA_EDITOR_RULER_STOPS } from "@/components/shared/MediaEditorShell";
import {
  MAX_VIDEO_OVERLAY_TEXT_ITEMS,
  MIN_VIDEO_OVERLAY_TEXT_DURATION_MS,
} from "@/components/shared/videoOverlayText";
import { Magnet, Plus, Trash2, Undo2 } from "@/components/ui/icons";
import { TooltipHint } from "@/components/ui/tooltip";
import { formatFrameTimestampTenths, formatShortcutHint } from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import { tryCapturePointer, tryReleasePointer } from "@/lib/pointerCapture";
import { cn } from "@/lib/utils";
import {
  clampPlayheadMs,
  formatTrimTimecode,
  percentOnTrack,
  pointerMsFromTrack,
  type OverlayTextSnapshot,
  type VideoOverlayTextDraftItem,
} from "./videoOverlayTextModel";
import { TRIM_STEP_LARGE_MS, TRIM_STEP_SMALL_MS } from "./videoTrimModel";

type ActiveTimelineDrag =
  | { readonly kind: "playhead"; readonly pointerId: number }
  | {
      readonly kind: "move" | "start" | "end";
      readonly pointerId: number;
      readonly itemIndex: number;
      readonly startClientX: number;
      readonly origStartMs: number;
      readonly origEndMs: number;
      readonly startSnapshot: OverlayTextSnapshot;
    };

export interface VideoOverlayTextTimelineProps {
  readonly items: readonly VideoOverlayTextDraftItem[];
  readonly selectedIndex: number;
  readonly durationMs: number;
  readonly playheadMs: number;
  readonly controlsDisabled: boolean;
  readonly submitting: boolean;
  readonly canUndo: boolean;
  readonly snapEnabled: boolean;
  readonly getSnapshot: () => OverlayTextSnapshot;
  readonly onSelectItem: (index: number) => void;
  readonly onAddPreset: (kind: "title" | "subtitle") => void;
  readonly onDeleteSelected: () => void;
  readonly onUndo: () => void;
  readonly onToggleSnap: () => void;
  readonly onSeek: (nextMs: number) => void;
  readonly onPause: () => void;
  readonly onFlushTyping: () => void;
  readonly onPreviewItemPatch: (index: number, patch: Partial<VideoOverlayTextDraftItem>) => void;
  readonly onCommitItemPatch: (index: number, patch: Partial<VideoOverlayTextDraftItem>) => void;
  readonly onCommitDragSnapshot: (index: number, startSnapshot: OverlayTextSnapshot) => void;
}

export function VideoOverlayTextTimeline({
  items,
  selectedIndex,
  durationMs,
  playheadMs,
  controlsDisabled,
  submitting,
  canUndo,
  snapEnabled,
  getSnapshot,
  onSelectItem,
  onAddPreset,
  onDeleteSelected,
  onUndo,
  onToggleSnap,
  onSeek,
  onPause,
  onFlushTyping,
  onPreviewItemPatch,
  onCommitItemPatch,
  onCommitDragSnapshot,
}: VideoOverlayTextTimelineProps): React.JSX.Element {
  const { messages } = useLocale();
  const trackRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<ActiveTimelineDrag | null>(null);
  const durationMsRef = useRef(durationMs);
  const playheadMsRef = useRef(playheadMs);
  const submittingRef = useRef(submitting);
  const controlsDisabledRef = useRef(controlsDisabled);

  durationMsRef.current = durationMs;
  playheadMsRef.current = playheadMs;
  submittingRef.current = submitting;
  controlsDisabledRef.current = controlsDisabled;

  const startPlayheadDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (submittingRef.current || durationMsRef.current <= 0 || event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.currentTarget.getAttribute("role") === "slider") {
        event.currentTarget.focus({ preventScroll: true });
      }
      dragRef.current = { kind: "playhead", pointerId: event.pointerId };
      tryCapturePointer(event.currentTarget, event.pointerId);
      onSeek(pointerMsFromTrack(event.clientX, trackRef.current, durationMsRef.current));
    },
    [onSeek],
  );

  const startClipDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>, index: number, kind: "move" | "start" | "end") => {
      if (controlsDisabledRef.current || durationMsRef.current <= 0 || event.button !== 0) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onFlushTyping();
      if (kind !== "move") {
        event.currentTarget.focus({ preventScroll: true });
        onPause();
      }
      const startSnapshot = getSnapshot();
      const item = startSnapshot.items[index];
      if (!item) return;
      if (startSnapshot.selectedIndex !== index) {
        onSelectItem(index);
      }
      dragRef.current = {
        kind,
        pointerId: event.pointerId,
        itemIndex: index,
        startClientX: event.clientX,
        origStartMs: item.startMs,
        origEndMs: item.endMs,
        startSnapshot,
      };
      tryCapturePointer(event.currentTarget, event.pointerId);
    },
    [getSnapshot, onFlushTyping, onPause, onSelectItem],
  );

  const moveDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      event.preventDefault();
      event.stopPropagation();
      const maxDuration = durationMsRef.current;
      if (drag.kind === "playhead") {
        onSeek(pointerMsFromTrack(event.clientX, trackRef.current, maxDuration));
        return;
      }
      const trackRect = trackRef.current?.getBoundingClientRect();
      if (!trackRect || trackRect.width <= 0 || maxDuration <= 0) return;
      if (drag.kind === "move") {
        const clipLen = Math.max(
          MIN_VIDEO_OVERLAY_TEXT_DURATION_MS,
          drag.origEndMs - drag.origStartMs,
        );
        const deltaMs = ((event.clientX - drag.startClientX) / trackRect.width) * maxDuration;
        const maxStart = Math.max(0, maxDuration - clipLen);
        const nextStart = Math.round(Math.min(maxStart, Math.max(0, drag.origStartMs + deltaMs)));
        const nextEnd = Math.min(maxDuration, nextStart + clipLen);
        onPreviewItemPatch(drag.itemIndex, {
          startMs: nextStart,
          endMs: nextEnd,
          startInput: formatTrimTimecode(nextStart),
          endInput: formatTrimTimecode(nextEnd),
        });
        return;
      }
      const pointerMs = pointerMsFromTrack(event.clientX, trackRef.current, maxDuration);
      if (drag.kind === "start") {
        const maxStart = Math.max(0, drag.origEndMs - MIN_VIDEO_OVERLAY_TEXT_DURATION_MS);
        const nextStart = Math.min(maxStart, Math.max(0, pointerMs));
        onPreviewItemPatch(drag.itemIndex, {
          startMs: nextStart,
          startInput: formatTrimTimecode(nextStart),
        });
        onSeek(nextStart);
      } else {
        const minEnd = Math.min(maxDuration, drag.origStartMs + MIN_VIDEO_OVERLAY_TEXT_DURATION_MS);
        const nextEnd = Math.min(maxDuration, Math.max(minEnd, pointerMs));
        onPreviewItemPatch(drag.itemIndex, {
          endMs: nextEnd,
          endInput: formatTrimTimecode(nextEnd),
        });
        onSeek(nextEnd);
      }
    },
    [onPreviewItemPatch, onSeek],
  );

  const endDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      dragRef.current = null;
      tryReleasePointer(event.currentTarget, event.pointerId);
      if (drag.kind === "playhead") return;
      onCommitDragSnapshot(drag.itemIndex, drag.startSnapshot);
    },
    [onCommitDragSnapshot],
  );

  const handleSliderKeyDown = useCallback(
    (
      event: ReactKeyboardEvent<HTMLElement>,
      kind: "playhead" | "start" | "end",
      itemIndex = -1,
    ) => {
      if (submittingRef.current || durationMsRef.current <= 0) return;
      const step = event.shiftKey ? TRIM_STEP_LARGE_MS : TRIM_STEP_SMALL_MS;
      const maxDuration = durationMsRef.current;
      if (kind === "playhead") {
        let nextMs: number | null = null;
        if (event.key === "ArrowLeft") nextMs = playheadMsRef.current - step;
        else if (event.key === "ArrowRight") nextMs = playheadMsRef.current + step;
        else if (event.key === "Home") nextMs = 0;
        else if (event.key === "End") nextMs = maxDuration;
        if (nextMs === null) return;
        event.preventDefault();
        event.stopPropagation();
        onSeek(nextMs);
        return;
      }
      const item = getSnapshot().items[itemIndex];
      if (!item) return;
      let delta = 0;
      if (event.key === "ArrowLeft") delta = -step;
      else if (event.key === "ArrowRight") delta = step;
      if (delta === 0) return;
      event.preventDefault();
      event.stopPropagation();
      onPause();
      if (kind === "start") {
        const nextStart = Math.min(
          Math.max(0, item.endMs - MIN_VIDEO_OVERLAY_TEXT_DURATION_MS),
          Math.max(0, item.startMs + delta),
        );
        onCommitItemPatch(itemIndex, {
          startMs: nextStart,
          startInput: formatTrimTimecode(nextStart),
        });
        onSeek(nextStart);
      } else {
        const nextEnd = Math.min(
          maxDuration,
          Math.max(
            Math.min(maxDuration, item.startMs + MIN_VIDEO_OVERLAY_TEXT_DURATION_MS),
            item.endMs + delta,
          ),
        );
        onCommitItemPatch(itemIndex, {
          endMs: nextEnd,
          endInput: formatTrimTimecode(nextEnd),
        });
        onSeek(nextEnd);
      }
    },
    [getSnapshot, onCommitItemPatch, onPause, onSeek],
  );

  const playheadPct = percentOnTrack(clampPlayheadMs(playheadMs, durationMs), durationMs);
  const playheadText = formatTrimTimecode(playheadMs);

  return (
    <div className="media-editor-timeline-dock">
      <div className="media-editor-tl-bar">
        <div className="media-editor-tl-bar-grp">
          <button
            type="button"
            className="media-editor-tl-txt-btn"
            data-testid="video-overlay-add-title"
            disabled={
              controlsDisabled || durationMs <= 0 || items.length >= MAX_VIDEO_OVERLAY_TEXT_ITEMS
            }
            onClick={() => onAddPreset("title")}
          >
            <Plus size={11} aria-hidden="true" />
            <span>{messages.videoOverlayTextAddTitle()}</span>
          </button>
          <button
            type="button"
            className="media-editor-tl-txt-btn"
            data-testid="video-overlay-add-subtitle"
            disabled={
              controlsDisabled || durationMs <= 0 || items.length >= MAX_VIDEO_OVERLAY_TEXT_ITEMS
            }
            onClick={() => onAddPreset("subtitle")}
          >
            <Plus size={11} aria-hidden="true" />
            <span>{messages.videoOverlayTextAddSubtitle()}</span>
          </button>
          <span className="media-editor-tl-sep" aria-hidden="true" />
          <TooltipHint
            label={formatShortcutHint(messages.videoOverlayTextDeleteSelected(), "Delete")}
            delay={300}
            side="top"
            sideOffset={6}
          >
            <button
              type="button"
              className="media-editor-icon-btn is-sm"
              data-testid="video-overlay-delete-selected"
              aria-label={messages.videoOverlayTextDeleteSelected()}
              disabled={controlsDisabled || items.length <= 1}
              onClick={onDeleteSelected}
            >
              <Trash2 size={12} aria-hidden="true" />
            </button>
          </TooltipHint>
          <TooltipHint
            label={formatShortcutHint(messages.videoOverlayTextUndo(), "Ctrl+Z")}
            delay={300}
            side="top"
            sideOffset={6}
          >
            <button
              type="button"
              className="media-editor-icon-btn is-sm"
              data-testid="video-overlay-undo"
              aria-label={messages.videoOverlayTextUndo()}
              disabled={submitting || !canUndo}
              onClick={onUndo}
            >
              <Undo2 size={12} aria-hidden="true" />
            </button>
          </TooltipHint>
        </div>
        <div className="media-editor-tl-bar-grp">
          <TooltipHint
            label={`${messages.videoOverlayTextSnapToggle()} (N)`}
            delay={300}
            side="top"
            sideOffset={6}
          >
            <button
              type="button"
              className={cn("media-editor-icon-btn is-sm", snapEnabled && "is-active")}
              data-testid="video-overlay-snap-toggle"
              aria-label={messages.videoOverlayTextSnapToggle()}
              aria-pressed={snapEnabled}
              disabled={controlsDisabled}
              onClick={onToggleSnap}
            >
              <Magnet size={12} aria-hidden="true" />
            </button>
          </TooltipHint>
          <span
            className="media-editor-tl-count"
            data-testid="video-overlay-item-count"
            aria-label={messages.videoOverlayTextItemCountAria(
              items.length,
              MAX_VIDEO_OVERLAY_TEXT_ITEMS,
            )}
          >
            {`${items.length} / ${MAX_VIDEO_OVERLAY_TEXT_ITEMS}`}
          </span>
        </div>
      </div>

      <div className="media-editor-tl-grid">
        <div className="media-editor-tl-hdrs">
          <div className="media-editor-tl-tc-corner" data-testid="video-overlay-tl-clock">
            {playheadText}
          </div>
          <div className="media-editor-tl-hdr">
            <span className="media-editor-trk-badge is-title">
              <span className="media-editor-trk-code">T1</span>
              <span>{messages.videoEditorTrackSubtitle()}</span>
            </span>
          </div>
          <div className="media-editor-tl-hdr">
            <span className="media-editor-trk-badge">
              <span className="media-editor-trk-code">V1</span>
              <span>{messages.videoEditorTrackVideo()}</span>
            </span>
          </div>
        </div>

        <div className="media-editor-tl-tracks">
          <div className="media-editor-tl-ruler" aria-hidden="true">
            {MEDIA_EDITOR_RULER_STOPS.map((stop) => (
              <span key={stop}>{formatFrameTimestampTenths(durationMs * stop)}</span>
            ))}
          </div>

          <div
            ref={trackRef}
            data-testid="video-overlay-timeline-track"
            role="group"
            aria-label={messages.videoOverlayTextTimelineAriaLabel()}
            className="media-editor-tl-lane-area"
            onPointerDown={startPlayheadDrag}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onLostPointerCapture={endDrag}
          >
            <div className="media-editor-tl-lane">
              <div className="media-editor-t1-track">
                {items.map((item, index) => {
                  const active = index === selectedIndex;
                  const startPct = percentOnTrack(
                    clampPlayheadMs(item.startMs, durationMs),
                    durationMs,
                  );
                  const endPct = percentOnTrack(
                    clampPlayheadMs(item.endMs, durationMs),
                    durationMs,
                  );
                  const label =
                    item.text.replace(/\s+/g, " ").trim() ||
                    messages.videoOverlayTextItemFallback();
                  return (
                    <div
                      key={item.id}
                      data-testid={`video-overlay-clip-${index}`}
                      data-active={active ? "true" : undefined}
                      aria-label={messages.videoOverlayTextClipAria(index + 1)}
                      className={cn("media-editor-sub-clip", active && "is-active")}
                      style={{
                        left: `${startPct}%`,
                        width: `${Math.max(0, endPct - startPct)}%`,
                      }}
                      onPointerDown={(event) => startClipDrag(event, index, "move")}
                      onPointerMove={moveDrag}
                      onPointerUp={endDrag}
                      onPointerCancel={endDrag}
                      onLostPointerCapture={endDrag}
                    >
                      <div
                        role="slider"
                        tabIndex={controlsDisabled ? -1 : 0}
                        data-testid={`video-overlay-clip-handle-start-${index}`}
                        data-media-focus="outer"
                        aria-label={messages.videoOverlayTextClipHandleStart(index + 1)}
                        aria-valuemin={0}
                        aria-valuemax={Math.max(0, item.endMs - MIN_VIDEO_OVERLAY_TEXT_DURATION_MS)}
                        aria-valuenow={clampPlayheadMs(item.startMs, durationMs)}
                        aria-valuetext={formatTrimTimecode(item.startMs)}
                        aria-disabled={controlsDisabled || undefined}
                        className="media-editor-sub-handle is-start"
                        onPointerDown={(event) => startClipDrag(event, index, "start")}
                        onPointerMove={moveDrag}
                        onPointerUp={endDrag}
                        onPointerCancel={endDrag}
                        onLostPointerCapture={endDrag}
                        onKeyDown={(event) => handleSliderKeyDown(event, "start", index)}
                      />
                      <span className="media-editor-sub-clip-label">{label}</span>
                      <div
                        role="slider"
                        tabIndex={controlsDisabled ? -1 : 0}
                        data-testid={`video-overlay-clip-handle-end-${index}`}
                        data-media-focus="outer"
                        aria-label={messages.videoOverlayTextClipHandleEnd(index + 1)}
                        aria-valuemin={Math.min(
                          durationMs,
                          item.startMs + MIN_VIDEO_OVERLAY_TEXT_DURATION_MS,
                        )}
                        aria-valuemax={durationMs}
                        aria-valuenow={clampPlayheadMs(item.endMs, durationMs)}
                        aria-valuetext={formatTrimTimecode(item.endMs)}
                        aria-disabled={controlsDisabled || undefined}
                        className="media-editor-sub-handle is-end"
                        onPointerDown={(event) => startClipDrag(event, index, "end")}
                        onPointerMove={moveDrag}
                        onPointerUp={endDrag}
                        onPointerCancel={endDrag}
                        onLostPointerCapture={endDrag}
                        onKeyDown={(event) => handleSliderKeyDown(event, "end", index)}
                      />
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="media-editor-tl-lane" aria-hidden="true">
              <div className="media-editor-v-strip" />
            </div>

            <div
              role="slider"
              tabIndex={submitting || durationMs <= 0 ? -1 : 0}
              data-testid="video-overlay-playhead"
              data-media-focus="outer"
              aria-label={messages.videoOverlayTextPlayhead()}
              aria-valuemin={0}
              aria-valuemax={durationMs}
              aria-valuenow={clampPlayheadMs(playheadMs, durationMs)}
              aria-valuetext={playheadText}
              aria-disabled={submitting || durationMs <= 0 || undefined}
              className="media-editor-tl-playhead"
              style={{ left: `${playheadPct}%` }}
              onPointerDown={startPlayheadDrag}
              onPointerMove={moveDrag}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              onLostPointerCapture={endDrag}
              onKeyDown={(event) => handleSliderKeyDown(event, "playhead")}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
