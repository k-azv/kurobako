import { useEffect, useRef, useState } from "react";
import type { MediaPreview, TaskSummary } from "@/mygo";
import { NodeFrame } from "./NodeFrame";
import { EmptyMediaNode } from "./EmptyMediaNode";
import { VersionSelector } from "./VersionSelector";

export function ImageNode({
  id,
  data,
}: {
  id: string;
  data: {
    media?: MediaPreview | null;
    name: string;
    revision?: number;
    versionCount: number;
    selectedVersionID: string;
    taskLocked?: boolean;
    displayTask?: TaskSummary | null;
  };
}): React.JSX.Element {
  const media = data.media;
  return (
    <NodeFrame
      nodeID={id}
      name={data.name}
      variant="image"
      taskLocked={data.taskLocked}
      displayTask={data.displayTask}
    >
      {media ? <LazyImagePreview media={media} /> : <EmptyMediaNode kind="图片" />}
      <VersionSelector
        nodeID={id}
        kind="image"
        versionCount={data.versionCount}
        selectedVersionID={data.selectedVersionID}
        taskLocked={Boolean(data.taskLocked)}
      />
    </NodeFrame>
  );
}

function LazyImagePreview({ media }: { media: MediaPreview }) {
  const holder = useRef<HTMLDivElement>(null);
  const [entered, setEntered] = useState(false);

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
  const previewURL = (media as { thumbnail_url?: string }).thumbnail_url || media.media_url;
  return (
    <div
      ref={holder}
      className="image-preview"
      style={{ aspectRatio: ratio }}
      data-media-width={media.width}
      data-media-height={media.height}
      data-media-ratio={ratio}
    >
      {entered ? (
        <img src={previewURL} alt={media.name || "图片内容"} draggable={false} decoding="async" />
      ) : (
        <span className="image-preview-placeholder">图片预览</span>
      )}
    </div>
  );
}
