import { AudioLines, FileText, Film, ImageIcon, Layers3 } from "@/components/ui/icons";
import { useState, type ReactElement } from "react";
import type { MediaPreview } from "@/api/client";
import type { NodeKind } from "@/components/nodeKinds";
import { mediaPosterThumbnailURL, mediaThumbnailURL } from "@/lib/mediaAssets";
import { cn } from "@/lib/utils";

export interface NodeThumbnailProps {
  kind: NodeKind | string;
  media: MediaPreview | null | undefined;
  className?: string;
}

export function NodeThumbnail({ kind, media, className }: NodeThumbnailProps): ReactElement {
  const [failedPoster, setFailedPoster] = useState<string | null>(null);
  return (
    <span
      className={cn(
        "node-thumbnail grid place-items-center overflow-hidden rounded-xs bg-interactive-rest text-ink-secondary [&_img]:block [&_img]:size-full [&_img]:object-cover [&_video]:block [&_video]:size-full [&_video]:object-cover",
        className,
      )}
      data-node-kind={kind}
      aria-hidden="true"
    >
      {nodeThumbnailVisual(kind, media, failedPoster, setFailedPoster)}
    </span>
  );
}

function nodeThumbnailVisual(
  kind: NodeKind | string,
  media: MediaPreview | null | undefined,
  failedPoster: string | null,
  onPosterError: (poster: string) => void,
): ReactElement {
  if (kind === "image") {
    const src = mediaThumbnailURL(media);
    if (src) {
      return <img src={src} alt="" draggable={false} decoding="async" loading="lazy" />;
    }
  }
  if (kind === "video") {
    const poster = mediaPosterThumbnailURL(media);
    if (poster && poster !== failedPoster) {
      return (
        <img
          src={poster}
          alt=""
          draggable={false}
          decoding="async"
          loading="lazy"
          onError={() => onPosterError(poster)}
        />
      );
    }
    if (!poster && media?.media_url) {
      return <video src={media.media_url} muted playsInline preload="metadata" />;
    }
  }
  let Icon = Layers3;
  if (kind === "image") Icon = ImageIcon;
  else if (kind === "text") Icon = FileText;
  else if (kind === "video") Icon = Film;
  else if (kind === "audio") Icon = AudioLines;
  return <Icon size={14} />;
}
