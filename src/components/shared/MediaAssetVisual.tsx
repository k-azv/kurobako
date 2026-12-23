import { useEffect, useRef, useState } from "react";
import { AudioLines, Film, ImageIcon } from "@/components/ui/icons";
import type { MediaPreview, NodeVersionPreview } from "@/api/client";
import { useLocale } from "@/lib/i18n";
import { mediaPosterThumbnailURL, mediaThumbnailURL } from "@/lib/mediaAssets";
import { cn } from "@/lib/utils";
import type { VersionKind } from "./workspaceContracts";

const visualByKind = {
  image: { Icon: ImageIcon, kind: "image" },
  video: { Icon: Film, kind: "video" },
  audio: { Icon: AudioLines, kind: "audio" },
} as const;

export const VERSION_WAVEFORM_HEIGHTS = [6, 10, 14, 8, 12, 16, 9, 13, 7, 11, 15, 9] as const;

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
  const { messages } = useLocale();
  const [failedPoster, setFailedPoster] = useState<string | null>(null);
  if (kind === "image" && mode === "thumbnail") {
    const src = mediaThumbnailURL(media);
    if (src) {
      return (
        <img
          className="block size-full object-cover"
          src={src}
          alt={name || media?.name || messages.sharedMediaImageAltFallback()}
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
          alt={name || media?.name || messages.sharedMediaVideoAltFallback()}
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
          aria-label={name || media.name || messages.sharedMediaVideoAltFallback()}
          muted
          playsInline
          preload="metadata"
        />
      );
    }
  }
  const visual = visualByKind[kind as keyof typeof visualByKind] ?? visualByKind.image;
  const labelsByKind = {
    image: messages.sharedMediaEmpty(),
    video: messages.sharedMediaKindVideo(),
    audio: messages.sharedMediaKindAudio(),
  } as const;
  const label = labelsByKind[visual.kind];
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
      {mode === "thumbnail" ? <small className="text-xs font-semibold">{label}</small> : null}
    </span>
  );
}

export function VersionVisual({
  version,
  kind,
}: {
  version: NodeVersionPreview;
  kind: VersionKind;
}): React.JSX.Element {
  const { messages } = useLocale();
  const [failedPoster, setFailedPoster] = useState<string | null>(null);
  // 无 IntersectionObserver 环境无法收到相交回调，默认可见以避免缺封面或封面失败视频永久停留暗室空白占位；守卫测试见 tests/versionStackPreviewSync.test.tsx
  const [inView, setInView] = useState(() => typeof IntersectionObserver === "undefined");
  const fallbackRef = useRef<HTMLSpanElement>(null);
  const media = version.media;
  const poster = kind === "video" ? mediaPosterThumbnailURL(media) : undefined;
  const needsVideoFallback =
    kind === "video" && Boolean(media?.media_url) && (!poster || poster === failedPoster);

  useEffect(() => {
    if (!needsVideoFallback || inView) return;
    if (typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const element = fallbackRef.current;
    if (!element) return;
    // 缺封面或封面加载失败的视频仅在真正进入视口（rootMargin: "0px"）后挂载 <video>；移除门控会让超大画布首屏集中发起大量无封面视频元数据请求，守卫测试见 tests/versionStackPreviewSync.test.tsx
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          setInView(true);
          observer.disconnect();
        }
      },
      { rootMargin: "0px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [inView, needsVideoFallback]);

  if (!media?.media_url) {
    return <MediaAssetVisual kind={kind} mode="icon" />;
  }
  if (kind === "audio") {
    return (
      <span className="version-audio-preview grid size-full place-items-center gap-[5px] bg-sunken">
        <span className="flex h-6 items-center gap-[3px]" aria-hidden="true">
          {VERSION_WAVEFORM_HEIGHTS.map((height, index) => (
            <i
              key={`${height}-${index}`}
              className="block w-[3px] rounded-micro bg-ink-primary"
              style={{ height: `${height}px` }}
            />
          ))}
        </span>
        <b className="font-mono text-[11px] font-semibold text-ink-secondary tabular-nums">
          {messages.sharedVersionBadge(version.version_number)}
        </b>
      </span>
    );
  }
  const alt = media.name || messages.sharedVersionAlt(version.version_number);
  if (kind === "video") {
    if (poster && poster !== failedPoster) {
      return (
        <img
          className="block size-full object-cover"
          src={poster}
          alt={alt}
          draggable={false}
          decoding="async"
          loading="lazy"
          onError={() => setFailedPoster(poster)}
        />
      );
    }
    return (
      <span ref={fallbackRef} className="block size-full bg-sunken">
        {inView ? (
          <video
            className="block size-full object-cover"
            src={media.media_url}
            aria-label={alt}
            muted
            playsInline
            preload="metadata"
          />
        ) : null}
      </span>
    );
  }
  return (
    <img
      className="block size-full object-cover"
      src={mediaThumbnailURL(media) ?? media.media_url}
      alt={alt}
      draggable={false}
      decoding="async"
      loading="lazy"
    />
  );
}
