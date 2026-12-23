import type { ReactElement } from "react";
import type { NodeVersion } from "@/api/client";
import { VersionVisual } from "@/components/shared/MediaAssetVisual";
import type { VersionKind } from "@/components/shared/workspaceContracts";

const GHOST_WAVEFORM_HEIGHTS = [6, 10, 14, 8, 12, 16, 9, 13, 7, 11, 15, 9] as const;

export interface VersionDragGhostState {
  readonly kind: VersionKind;
  readonly version: NodeVersion;
  readonly offsetX: number;
  readonly offsetY: number;
}

export function VersionDragGhost({ ghost }: { ghost: VersionDragGhostState }): ReactElement {
  const badge = `V${ghost.version.version_number}`;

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
            {GHOST_WAVEFORM_HEIGHTS.map((height, index) => (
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
        <div className="relative h-[54px] w-[88px] overflow-hidden rounded-sm bg-glass-popover opacity-90 shadow-hud-pill ring-1 ring-inset ring-rim-highlight">
          <VersionVisual version={ghost.version} kind={ghost.kind} />
          <span className="absolute top-[3px] left-[3px] rounded-micro bg-media-overlay px-[4px] py-px font-mono text-[11px] font-semibold leading-[1.15] tabular-nums text-ink-primary">
            {badge}
          </span>
        </div>
      )}
    </div>
  );
}
