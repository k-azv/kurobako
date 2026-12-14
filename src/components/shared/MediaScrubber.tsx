import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { formatDuration } from "@/lib/formatters";
import { cn } from "@/lib/utils";

export { formatPlaybackTime } from "@/lib/formatters";

export function MediaScrubber({
  value,
  max,
  label,
  testID,
  showTime = false,
  className = "",
  onSeek,
}: {
  value: number;
  max: number;
  label: string;
  testID?: string;
  showTime?: boolean;
  className?: string;
  onSeek: (value: number) => void;
}): React.JSX.Element {
  const [dragging, setDragging] = useState(false);
  const track = useRef<HTMLDivElement>(null);
  const ratio = max > 0 ? Math.min(1, Math.max(0, value / max)) : 0;

  return (
    <div
      className={cn("media-scrubber flex min-w-0 flex-1 items-center gap-[7px]", className)}
      data-testid={testID}
    >
      <div
        ref={track}
        className="media-scrubber-track relative h-1 min-w-0 flex-1 cursor-pointer touch-none overflow-hidden rounded-pill bg-interactive-strong"
        data-media-focus="outer"
        role="slider"
        tabIndex={0}
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={value}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.stopPropagation();
          event.preventDefault();
          try {
            event.currentTarget.setPointerCapture(event.pointerId);
          } catch {
            // Synthetic automation events do not own a pointer capture.
          }
          setDragging(true);
          seekFromElementPointer(event, track.current, max, onSeek);
        }}
        onPointerMove={(event) => {
          if (!dragging) return;
          event.stopPropagation();
          seekFromElementPointer(event, track.current, max, onSeek);
        }}
        onPointerUp={(event) => {
          if (event.button !== 0) {
            setDragging(false);
            return;
          }
          event.stopPropagation();
          seekFromElementPointer(event, track.current, max, onSeek);
          setDragging(false);
        }}
        onPointerCancel={() => setDragging(false)}
        onKeyDown={(event) => {
          const delta = event.shiftKey ? max / 10 : max / 100;
          if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
            event.preventDefault();
            event.stopPropagation();
            onSeek(Math.max(0, value - delta));
          }
          if (event.key === "ArrowRight" || event.key === "ArrowUp") {
            event.preventDefault();
            event.stopPropagation();
            onSeek(Math.min(max, value + delta));
          }
        }}
      >
        <span
          className="media-scrubber-fill pointer-events-none absolute inset-y-0 left-0 rounded-pill bg-ink-primary"
          style={{ width: `${ratio * 100}%` }}
        />
      </div>
      {showTime ? (
        <span className="media-scrubber-time font-mono text-[11px] whitespace-nowrap text-ink-primary/80 tabular-nums">
          {formatTime(value)} / {formatTime(max)}
        </span>
      ) : null}
    </div>
  );
}

export function seekFromElementPointer(
  event: ReactPointerEvent<HTMLElement>,
  target: HTMLElement | null,
  duration: number,
  onSeek: (value: number) => void,
): void {
  const bounds = target?.getBoundingClientRect();
  if (!bounds || bounds.width <= 0 || duration <= 0) return;
  const ratio = Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width));
  onSeek(ratio * duration);
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return formatDuration(0);
  return formatDuration(Math.floor(seconds) * 1000);
}
