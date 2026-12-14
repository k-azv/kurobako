import type { PlaybackVolumeState } from "./playbackVolume";
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@/components/ui/slider";
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { formatNumber, formatPercent } from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import {
  effectivePlaybackVolumePct,
  persistPlaybackVolume,
  setPlaybackVolumePct,
  stepPlaybackVolume,
  togglePlaybackMuted,
  usePlaybackVolume,
} from "./playbackVolume";
import { Volume1, Volume2, VolumeX } from "@/components/ui/icons";

export interface VolumeControlProps {
  variant: "horizontal" | "vertical";
  testID?: string;
}

function volumeIcon(effectivePct: number) {
  if (effectivePct === 0) return VolumeX;
  if (effectivePct < 55) return Volume1;
  return Volume2;
}

export function VolumeControl({ variant, testID }: VolumeControlProps): React.JSX.Element {
  const { messages } = useLocale();
  const state = usePlaybackVolume();
  const effective = effectivePlaybackVolumePct(state);
  const isHorizontal = variant === "horizontal";
  // WebKitGTK suppresses :focus-within while the window is unfocused (including headless mutter E2E); mirror focus via React state
  const [focused, setFocused] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    return () => {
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

  const { handleThumbKeyDown } = createVolumeKeyHandler(state);

  const Icon = volumeIcon(effective);

  return (
    // 画布集中式焦点暂停优先豁免 .volume-control，使顶栏与查看器音量操作不中断播放
    <div
      ref={rootRef}
      className={cn("volume-control", `volume-control--${variant}`, focused && "is-focused")}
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
        data-media-focus={isHorizontal ? undefined : "outer"}
        data-testid={testID ? `${testID}-mute` : undefined}
        aria-label={state.muted ? messages.sharedVolumeUnmute() : messages.sharedVolumeMute()}
        aria-pressed={state.muted}
        title={state.muted ? messages.sharedVolumeUnmute() : messages.sharedVolumeMute()}
        onClick={() => togglePlaybackMuted()}
      >
        <Icon size={16} />
      </button>

      <div
        className={cn("volume-popover", `volume-popover--${variant}`)}
        data-testid={testID ? `${testID}-popover` : undefined}
        role="group"
        aria-label={messages.sharedVolumeLabel()}
      >
        <Slider
          className="volume-slider"
          min={0}
          max={100}
          step={5}
          largeStep={10}
          orientation={variant}
          value={effective}
          onValueChange={(nextValue, details) => {
            setPlaybackVolumePct(nextValue, {
              persist: details.reason !== "drag",
            });
          }}
          onValueCommitted={() => {
            persistPlaybackVolume();
          }}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <SliderControl
            className={cn("volume-slider-control", `volume-slider-control--${variant}`)}
            data-testid={testID ? `${testID}-slider` : undefined}
          >
            <SliderTrack
              className={cn("volume-track", `volume-track--${variant}`)}
              data-media-focus-within={isHorizontal ? undefined : "outer"}
            >
              <SliderIndicator />
              <SliderThumb
                aria-label={messages.sharedVolumeLabel()}
                aria-valuetext={formatPercent(effective / 100)}
                className={cn("volume-thumb", `volume-thumb--${variant}`)}
                onKeyDown={handleThumbKeyDown}
              />
            </SliderTrack>
          </SliderControl>
        </Slider>

        <span className="volume-percent" data-testid={testID ? `${testID}-value` : undefined}>
          {isHorizontal ? formatPercent(effective / 100) : formatNumber(effective)}
        </span>
      </div>
    </div>
  );
}

function createVolumeKeyHandler(state: PlaybackVolumeState) {
  const handleThumbKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "PageUp" || event.key === "PageDown") {
      event.stopPropagation();
    }
    if (!state.muted) return;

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
    if (event.key === "PageUp") {
      event.preventDefault();
      stepPlaybackVolume(10);
      return;
    }
    if (event.key === "PageDown") {
      event.preventDefault();
      stepPlaybackVolume(-10);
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
  return { handleThumbKeyDown };
}
