import { useEffect, useRef, useState } from "react";
import { ImageIcon } from "@/components/ui/icons";
import type { MediaPreview, NodeVersionPreview } from "@/api/client";
import type { TaskUnit } from "@/lib/taskState";
import { useLocale } from "@/lib/i18n";
import { EmptyMediaNode, NodeFrame } from "./NodeFrame";
import { VersionSelector } from "./VersionSelector";

export function ImageNode({
  id,
  data,
  selected = false,
}: {
  id: string;
  data: {
    media?: MediaPreview | null;
    name: string;
    layoutWidth?: number;
    layoutHeight?: number;
    revision?: number;
    versionCount: number;
    selectedVersionID: string;
    versionPreviews?: NodeVersionPreview[];
    taskLocked?: boolean;
    displayTask?: TaskUnit | null;
  };
  selected?: boolean;
}): React.JSX.Element {
  const media = data.media;
  return (
    <NodeFrame
      nodeID={id}
      name={data.name}
      variant="image"
      layoutWidth={data.layoutWidth}
      layoutHeight={data.layoutHeight}
      media={media}
      selected={selected}
      resizable
      taskLocked={data.taskLocked}
      displayTask={data.displayTask}
    >
      {media ? <LazyImagePreview media={media} /> : <EmptyMediaNode kind="image" />}
      <VersionSelector
        nodeID={id}
        kind="image"
        versionCount={data.versionCount}
        selectedVersionID={data.selectedVersionID}
        versionPreviews={data.versionPreviews}
        taskLocked={Boolean(data.taskLocked)}
      />
    </NodeFrame>
  );
}

function LazyImagePreview({ media }: { media: MediaPreview }) {
  const { messages } = useLocale();
  const holder = useRef<HTMLDivElement>(null);
  const [entered, setEntered] = useState(false);
  const [failedURL, setFailedURL] = useState<string | null>(null);

  useEffect(() => {
    if (entered) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          setEntered(true);
          observer.disconnect();
        }
      },
      { rootMargin: "300px" },
    );
    if (holder.current) observer.observe(holder.current);
    return () => observer.disconnect();
  }, [entered]);

  const ratio = media.width > 0 && media.height > 0 ? media.width / media.height : 16 / 9;
  const previewURL = media.thumbnail_url || media.media_url;
  const alt = media.name || messages.nodeCardImageContentFallback();
  const loadFailed = Boolean(previewURL && failedURL === previewURL);
  let content: React.JSX.Element;
  if (!entered) {
    content = (
      <span className="text-[11px] text-ink-muted">
        {messages.nodeCardImagePreviewPlaceholder()}
      </span>
    );
  } else if (!previewURL || loadFailed) {
    content = (
      <div
        className="flex size-full flex-col items-center justify-center gap-1.5 bg-base text-ink-muted"
        role="img"
        aria-label={alt}
        data-testid="image-node-fallback"
      >
        <ImageIcon size={20} aria-hidden="true" />
        <span className="text-[11px]">{messages.nodeCardImagePreviewPlaceholder()}</span>
      </div>
    );
  } else {
    content = (
      <img
        src={previewURL}
        alt={alt}
        draggable={false}
        decoding="async"
        onError={() => setFailedURL(previewURL)}
      />
    );
  }
  return (
    <div
      ref={holder}
      className="image-preview m-0 grid w-full place-items-center overflow-hidden bg-sunken [&_img]:block [&_img]:size-full [&_img]:object-cover"
      style={{ aspectRatio: ratio }}
      data-media-width={media.width}
      data-media-height={media.height}
      data-media-ratio={ratio}
    >
      {content}
    </div>
  );
}
