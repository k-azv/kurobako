import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { cn } from "../../lib/utils";
import {
  effectivePlaybackVolumePct,
  persistPlaybackVolume,
  setPlaybackVolumePct,
  stepPlaybackVolume,
  togglePlaybackMuted,
  usePlaybackVolume,
} from "../../playbackVolume";
import { Volume1, Volume2, VolumeX } from "./icons";

export interface VolumeControlProps {
  variant: "horizontal" | "vertical";
  testID?: string;
  className?: string;
}

function volumeIcon(effectivePct: number) {
  if (effectivePct === 0) return VolumeX;
  if (effectivePct < 55) return Volume1;
  return Volume2;
}

export function VolumeControl({
  variant,
  testID,
  className,
}: VolumeControlProps) {
  const state = usePlaybackVolume();
  const effective = effectivePlaybackVolumePct(state);
  const isHorizontal = variant === "horizontal";
  const [dragging, setDragging] = useState(false);
  // WebKitGTK suppresses :focus-within while the window is unfocused (including headless mutter E2E); mirror focus via React state
  const [focused, setFocused] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  const cleanupDragListeners = () => {
    dragCleanupRef.current?.();
    dragCleanupRef.current = null;
  };

  useEffect(() => {
    return () => {
      cleanupDragListeners();
      persistPlaybackVolume();
    };
  }, []);

  useEffect(() => {
    const node = rootRef.current;
    if (!node) return;
    const handleWheel = (event: WheelEvent) => {
      if (event.deltaY === 0) return;
      event.preventDefault();
      event.stopPropagation();
      stepPlaybackVolume(event.deltaY < 0 ? 5 : -5);
    };
    node.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      node.removeEventListener("wheel", handleWheel);
    };
  }, []);

  const updateFromClientPoint = (
    clientX: number,
    clientY: number,
    target: HTMLDivElement,
    persist: boolean,
  ) => {
    const rect = target.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const rawRatio = isHorizontal
      ? (clientX - rect.left) / rect.width
      : (rect.bottom - clientY) / rect.height;
    const ratio = Math.min(1, Math.max(0, rawRatio));
    setPlaybackVolumePct(Math.round(ratio * 100), { persist });
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 10 : 5;
    if (event.key === "ArrowUp" || event.key === "ArrowRight") {
      event.preventDefault();
      event.stopPropagation();
      stepPlaybackVolume(step);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowLeft") {
      event.preventDefault();
      event.stopPropagation();
      stepPlaybackVolume(-step);
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      setPlaybackVolumePct(0);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      event.stopPropagation();
      setPlaybackVolumePct(100);
    }
  };

  const Icon = volumeIcon(effective);

  return (
    // Keep .volume-control--horizontal independent of .hud-pill so focusing it never triggers canvas usePlaybackLifecycle auto-pause
    <div
      ref={rootRef}
      className={cn(
        "volume-control",
        `volume-control--${variant}`,
        dragging && "is-dragging",
        focused && "is-focused",
        className,
      )}
      data-testid={testID}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setFocused(false);
          persistPlaybackVolume();
        }
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        className={cn("volume-mute-button", state.muted && "is-muted")}
        data-testid={testID ? `${testID}-mute` : undefined}
        aria-label={state.muted ? "取消静音" : "静音"}
        aria-pressed={state.muted}
        title={state.muted ? "取消静音" : "静音"}
        onClick={() => togglePlaybackMuted()}
      >
        <Icon size={16} />
      </button>

      <div
        className={cn("volume-popover", `volume-popover--${variant}`)}
        data-testid={testID ? `${testID}-popover` : undefined}
        role="group"
        aria-label="播放音量"
      >
        <div
          className={cn("volume-track", `volume-track--${variant}`)}
          data-testid={testID ? `${testID}-slider` : undefined}
          role="slider"
          tabIndex={0}
          aria-label="播放音量"
          aria-orientation={variant}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={effective}
          aria-valuetext={`${effective}%`}
          onPointerDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
            const slider = event.currentTarget;
            const pointerId = event.pointerId;
            try {
              slider.setPointerCapture(pointerId);
            } catch {
              // Synthetic automation events do not own a pointer capture
            }
            cleanupDragListeners();
            setDragging(true);
            updateFromClientPoint(event.clientX, event.clientY, slider, false);

            const finish = (pointerEvent: globalThis.PointerEvent) => {
              if (pointerEvent.pointerId !== pointerId) return;
              if (pointerEvent.type === "pointerup") {
                updateFromClientPoint(
                  pointerEvent.clientX,
                  pointerEvent.clientY,
                  slider,
                  false,
                );
              }
              cleanupDragListeners();
              setDragging(false);
              persistPlaybackVolume();
              try {
                if (slider.hasPointerCapture(pointerId)) {
                  slider.releasePointerCapture(pointerId);
                }
              } catch {
                // Synthetic automation events do not own a pointer capture
              }
            };

            const move = (pointerEvent: globalThis.PointerEvent) => {
              if (pointerEvent.pointerId !== pointerId) return;
              updateFromClientPoint(
                pointerEvent.clientX,
                pointerEvent.clientY,
                slider,
                false,
              );
            };

            const cancelOnBlur = () => {
              cleanupDragListeners();
              setDragging(false);
              persistPlaybackVolume();
            };

            window.addEventListener("pointermove", move, true);
            window.addEventListener("pointerup", finish, true);
            window.addEventListener("pointercancel", finish, true);
            window.addEventListener("blur", cancelOnBlur);
            dragCleanupRef.current = () => {
              window.removeEventListener("pointermove", move, true);
              window.removeEventListener("pointerup", finish, true);
              window.removeEventListener("pointercancel", finish, true);
              window.removeEventListener("blur", cancelOnBlur);
            };
          }}
          onKeyDown={handleKeyDown}
        >
          <div
            className={cn("volume-fill", `volume-fill--${variant}`)}
            style={{ [isHorizontal ? "width" : "height"]: `${effective}%` }}
          />
          <div
            className={cn("volume-thumb", `volume-thumb--${variant}`)}
            style={{ [isHorizontal ? "left" : "bottom"]: `${effective}%` }}
          />
        </div>

        <span
          className="volume-percent"
          data-testid={testID ? `${testID}-value` : undefined}
        >
          {isHorizontal ? `${effective}%` : effective}
        </span>
      </div>
    </div>
  );
}
