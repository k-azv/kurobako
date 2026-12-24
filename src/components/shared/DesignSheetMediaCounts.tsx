import type { ReactElement } from "react";
import { AudioLines, Film, ImageIcon } from "@/components/ui/icons";
import { formatNumber } from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";

interface DesignSheetMediaCountItem {
  kind: string;
  compatible?: boolean;
}

export interface DesignSheetMediaCountsProps {
  items: readonly DesignSheetMediaCountItem[];
  dimIncompatible?: boolean;
  iconSize?: number;
  className?: string;
  testID?: string;
}

interface KindCount {
  total: number;
  compatible: number;
}

const ORDERED_KINDS = [
  { kind: "video", Icon: Film },
  { kind: "image", Icon: ImageIcon },
  { kind: "audio", Icon: AudioLines },
] as const;

export function DesignSheetMediaCounts({
  items,
  dimIncompatible = false,
  iconSize = 12,
  className,
  testID,
}: DesignSheetMediaCountsProps): ReactElement | null {
  const { messages } = useLocale();
  const counts: Record<"video" | "image" | "audio", KindCount> = {
    video: { total: 0, compatible: 0 },
    image: { total: 0, compatible: 0 },
    audio: { total: 0, compatible: 0 },
  };
  for (const item of items) {
    if (item.kind === "video" || item.kind === "image" || item.kind === "audio") {
      counts[item.kind].total += 1;
      if (item.compatible !== false) {
        counts[item.kind].compatible += 1;
      }
    }
  }

  const visibleKinds = ORDERED_KINDS.filter(({ kind }) => counts[kind].total > 0);
  if (visibleKinds.length === 0) return null;

  const ariaParts = visibleKinds.map(({ kind }) => {
    const count = counts[kind].total;
    if (kind === "video") return messages.libraryDesignSheetMediaCountVideos(count);
    if (kind === "image") return messages.libraryDesignSheetMediaCountImages(count);
    return messages.libraryDesignSheetMediaCountAudios(count);
  });

  return (
    <span
      className={cn(
        "inline-flex flex-none items-center gap-2 font-mono text-[11px] font-semibold tabular-nums text-ink-secondary",
        className,
      )}
      data-testid={testID}
      aria-label={ariaParts.join(", ")}
    >
      {visibleKinds.map(({ kind, Icon }) => {
        const entry = counts[kind];
        const incompatible = dimIncompatible && entry.compatible === 0;
        return (
          <span
            key={kind}
            className={cn("inline-flex items-center gap-0.5", incompatible && "opacity-40")}
            data-media-kind={kind}
            data-incompatible={incompatible ? "true" : undefined}
          >
            <Icon size={iconSize} aria-hidden="true" />
            <span>{formatNumber(entry.total)}</span>
          </span>
        );
      })}
    </span>
  );
}
