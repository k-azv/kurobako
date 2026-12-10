import { useState } from "react";
import { AudioLines, Film, ImageIcon } from "@/components/ui/icons";
import type { MediaPreview, NodeVersion } from "@/api/client";
import { mediaPosterThumbnailURL, mediaThumbnailURL } from "@/lib/mediaAssets";
import { cn } from "@/lib/utils";
import type { VersionKind } from "./workspaceContracts";

const visualByKind = {
  image: { Icon: ImageIcon, label: "空媒体" },
  video: { Icon: Film, label: "视频" },
  audio: { Icon: AudioLines, label: "音频" },
} as const;

const versionWaveformHeights = [6, 10, 14, 8, 12, 16, 9, 13, 7, 11, 15, 9] as const;

export function MediaAssetVisual({
  kind,
  media,
  name,
  mode = "thumbnail",
}: {
  kind: string;
  media?: MediaPreview | null;
  name?: string;
  mode?: "thumbnail" | "icon";
}): React.JSX.Element {
  const [failedPoster, setFailedPoster] = useState<string | null>(null);
  if (kind === "image" && mode === "thumbnail") {
    const src = mediaThumbnailURL(media);
    if (src) {
      return (
        <img
          className="block size-full object-cover"
          src={src}
          alt={name || media?.name || "图片素材"}
          draggable={false}
          decoding="async"
          loading="lazy"
        />
      );
    }
  }
  if (kind === "video" && mode === "thumbnail") {
    const poster = mediaPosterThumbnailURL(media);
    if (poster && poster !== failedPoster) {
      return (
        <img
          className="block size-full object-cover"
          src={poster}
          alt={name || media?.name || "视频素材"}
          draggable={false}
          decoding="async"
          loading="lazy"
          onError={() => setFailedPoster(poster)}
        />
      );
    }
    if (!poster && media?.media_url) {
      return (
        <video
          className="block size-full object-cover"
          src={media.media_url}
          aria-label={name || media.name || "视频素材"}
          muted
          playsInline
          preload="metadata"
        />
      );
    }
  }
  const visual = visualByKind[kind as keyof typeof visualByKind] ?? {
    Icon: ImageIcon,
    label: "空媒体",
  };
  const Icon = visual.Icon;
  return (
    <span
      className={cn(
        "media-asset-icon flex size-full flex-col items-center justify-center gap-[3px] bg-base text-ink-secondary",
        kind === "audio" && "text-ink-primary",
      )}
      aria-hidden="true"
    >
      <Icon size={mode === "thumbnail" ? 22 : 16} />
      {mode === "thumbnail" ? (
        <small className="text-xs font-semibold">{visual.label}</small>
      ) : null}
    </span>
  );
}

export function VersionVisual({
  version,
  kind,
}: {
  version: NodeVersion;
  kind: VersionKind;
}): React.JSX.Element {
  const media = version.media;
  if (!media?.media_url) {
    return <MediaAssetVisual kind={kind} mode="icon" />;
  }
  if (kind === "audio") {
    return (
      <span className="version-audio-preview grid size-full place-items-center gap-[5px] bg-sunken">
        <span className="flex h-6 items-center gap-[3px]" aria-hidden="true">
          {versionWaveformHeights.map((height, index) => (
            <i
              key={`${height}-${index}`}
              className="block w-[3px] rounded-micro bg-ink-primary"
              style={{ height: `${height}px` }}
            />
          ))}
        </span>
        <b className="font-mono text-[11px] font-semibold text-ink-secondary tabular-nums">
          V{version.version_number}
        </b>
      </span>
    );
  }
  if (kind === "video") {
    return (
      <video
        className="block size-full object-cover"
        src={media.media_url}
        aria-label={media.name || `版本 V${version.version_number}`}
        muted
        playsInline
        preload="metadata"
      />
    );
  }
  return (
    <img
      className="block size-full object-cover"
      src={media.media_url}
      alt={media.name || `版本 V${version.version_number}`}
      draggable={false}
      decoding="async"
      loading="lazy"
    />
  );
}
