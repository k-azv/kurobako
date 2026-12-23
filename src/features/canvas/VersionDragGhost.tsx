import type { ReactElement } from "react";
import type { NodeVersion } from "@/api/client";
import { VERSION_WAVEFORM_HEIGHTS, VersionVisual } from "@/components/shared/MediaAssetVisual";
import type { VersionKind } from "@/components/shared/workspaceContracts";

export interface VersionDragGhostState {
  readonly kind: VersionKind;
  readonly version: NodeVersion;
  readonly offsetX: number;
  readonly offsetY: number;
}

const DEFAULT_GHOST_SIZE = { width: 88, height: 54 } as const;
const MAX_GHOST_EDGE = 88;
const TARGET_GHOST_AREA = 64 * 64;
const MIN_LANDSCAPE_HEIGHT = 38;
const MIN_PORTRAIT_WIDTH = 44;

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

function deriveVersionDragGhostSize(media?: NodeVersion["media"]): {
  width: number;
  height: number;
} {
  const width = media?.width ?? 0;
  const height = media?.height ?? 0;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { ...DEFAULT_GHOST_SIZE };
  }
  const ratio = width / height;
  const rawWidth = Math.sqrt(TARGET_GHOST_AREA * ratio);
  const rawHeight = Math.sqrt(TARGET_GHOST_AREA / ratio);
  if (rawWidth > MAX_GHOST_EDGE) {
    return {
      width: MAX_GHOST_EDGE,
      height: clampInt(MAX_GHOST_EDGE / ratio, MIN_LANDSCAPE_HEIGHT, MAX_GHOST_EDGE),
    };
  }
  if (rawHeight > MAX_GHOST_EDGE) {
    return {
      width: clampInt(MAX_GHOST_EDGE * ratio, MIN_PORTRAIT_WIDTH, MAX_GHOST_EDGE),
      height: MAX_GHOST_EDGE,
    };
  }
  return {
    width: clampInt(rawWidth, MIN_PORTRAIT_WIDTH, MAX_GHOST_EDGE),
    height: clampInt(rawHeight, MIN_LANDSCAPE_HEIGHT, MAX_GHOST_EDGE),
  };
}

export function VersionDragGhost({ ghost }: { ghost: VersionDragGhostState }): ReactElement {
  const badge = `V${ghost.version.version_number}`;
  const mediaSize = ghost.kind === "audio" ? null : deriveVersionDragGhostSize(ghost.version.media);

  return (
    <div
      className="pointer-events-none absolute z-[110] -translate-x-1/2 -translate-y-1/2 select-none"
      style={{ left: ghost.offsetX, top: ghost.offsetY }}
      data-testid="version-drag-ghost"
      data-version-drag-ghost="true"
      aria-hidden="true"
    >
      {ghost.kind === "audio" ? (
        <div className="flex h-[38px] items-center gap-2 rounded-sm bg-glass-popover px-2.5 opacity-90 shadow-hud-pill ring-1 ring-inset ring-rim-highlight">
          <span className="flex h-[18px] items-center gap-[1.5px]">
            {VERSION_WAVEFORM_HEIGHTS.map((height, index) => (
              <span
                key={`${height}-${index}`}
                className="w-0.5 flex-none rounded-micro bg-wave-played"
                style={{ height: `${height}px` }}
              />
            ))}
          </span>
          <span className="font-mono text-[11px] font-semibold leading-[1.3] tabular-nums whitespace-nowrap text-ink-primary">
            {badge}
          </span>
        </div>
      ) : (
        <div
          className="relative overflow-hidden rounded-sm bg-glass-popover opacity-90 shadow-hud-pill ring-1 ring-inset ring-rim-highlight"
          style={{ width: `${mediaSize!.width}px`, height: `${mediaSize!.height}px` }}
        >
          <VersionVisual version={ghost.version} kind={ghost.kind} />
          <span className="absolute top-[3px] left-[3px] rounded-micro bg-media-overlay px-[4px] py-px font-mono text-[11px] font-semibold leading-[1.15] tabular-nums text-ink-primary">
            {badge}
          </span>
        </div>
      )}
    </div>
  );
}
