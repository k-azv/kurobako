import type { PointerEvent as ReactPointerEvent } from "react";
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@/components/ui/slider";
import { formatDuration } from "@/lib/formatters";
import { cn } from "@/lib/utils";

export { formatPlaybackTime } from "@/lib/formatters";

export function MediaScrubber({
  value,
  max,
  label,
  testID,
  showTime = false,
  variant = "default",
  className = "",
  onSeek,
}: {
  value: number;
  max: number;
  label: string;
  testID?: string;
  showTime?: boolean;
  variant?: "default" | "edge";
  className?: string;
  onSeek: (value: number) => void;
}): React.JSX.Element {
  const disabled = !Number.isFinite(max) || max <= 0;
  const safeMax = disabled ? 1 : max;
  const clampedValue = disabled ? 0 : Math.min(safeMax, Math.max(0, value));
  const valueText = disabled
    ? formatTime(0)
    : `${formatTime(clampedValue)} / ${formatTime(safeMax)}`;

  return (
    <div
      className={cn(
        "media-scrubber flex min-w-0 flex-1 items-center gap-[7px]",
        variant === "edge" && "media-scrubber--edge",
        className,
      )}
      data-testid={testID}
    >
      <Slider
        className="media-scrubber-root min-w-0 flex-1"
        min={0}
        max={safeMax}
        step={safeMax / 100}
        largeStep={safeMax / 10}
        value={clampedValue}
        disabled={disabled}
        onValueChange={(nextValue) => {
          if (!disabled) onSeek(nextValue);
        }}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <SliderControl className="media-scrubber-control">
          <SliderTrack className="media-scrubber-track" data-media-focus-within="outer">
            <SliderIndicator className="media-scrubber-fill" />
            <SliderThumb
              className="media-scrubber-thumb"
              aria-label={label}
              aria-valuetext={valueText}
            />
          </SliderTrack>
        </SliderControl>
      </Slider>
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
